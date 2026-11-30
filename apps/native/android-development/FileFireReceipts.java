package dev.klaxon.v2.androiddevelopment;

import java.io.EOFException;
import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.channels.OverlappingFileLockException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HashSet;
import java.util.Set;
import static dev.klaxon.v2.androiddevelopment.ReminderSchedule.*;

/**
 * One ledger at a stable path in the installation's private no-backup directory.
 * All users of that path must participate in the file lock. Never unlink, replace or restore the
 * ledger while this installation can receive an old occurrence.
 */
final class FileFireReceipts implements FireReceipts {
    private static final int DIGEST_BYTES = 32;
    private static final byte[] FORMAT = "klaxon.dev/fire-receipts/v1".getBytes(StandardCharsets.US_ASCII);
    private static final byte[] EMPTY = new byte[0];
    private final File path;

    FileFireReceipts(File path) { this.path = path; }

    // Only during known fresh installation setup. An absent ledger on ordinary open is ambiguous.
    static synchronized void initializeNew(File path) throws IOException {
        if (!path.createNewFile()) throw new IOException("Receipt ledger already exists");
        try (RandomAccessFile storage = new RandomAccessFile(path, "rw")) {
            FileChannel file = storage.getChannel();
            file.lock(); // Released by close. Other processes deny claims until setup completes.
            write(file, checksum(EMPTY, EMPTY));
            file.force(true);
        }
    }

    public void removeRecorded(Scope scope, Set<String> candidates) throws IOException {
        withLedger(path, (file, payload) -> {
            if (payload.length == MAX_RECEIPTS * DIGEST_BYTES) {
                candidates.clear();
                return null;
            }
            Set<ByteBuffer> recorded = new HashSet<>();
            for (int i = 0; i < payload.length; i += DIGEST_BYTES) {
                recorded.add(ByteBuffer.wrap(payload, i, DIGEST_BYTES));
            }
            candidates.removeIf(id -> recorded.contains(ByteBuffer.wrap(key(scope, id))));
            return null;
        });
    }

    public boolean recordIfAbsent(Scope scope, String id) throws IOException {
        byte[] key = key(scope, id);
        ByteBuffer wanted = ByteBuffer.wrap(key);
        return withLedger(path, (file, payload) -> {
            for (int i = 0; i < payload.length; i += DIGEST_BYTES) {
                if (wanted.equals(ByteBuffer.wrap(payload, i, DIGEST_BYTES))) return false;
            }
            if (payload.length == MAX_RECEIPTS * DIGEST_BYTES) throw new IOException("Receipt capacity reached");
            // readPayload leaves the channel at EOF. A torn append or checksum disables the ledger.
            write(file, key);
            file.position(0);
            write(file, checksum(payload, key));
            file.force(true);
            return true;
        });
    }

    private interface Operation<T> {
        T run(FileChannel file, byte[] payload) throws IOException;
    }

    // Serialize opens/closes inside this VM as POSIX locks are process-scoped. The file lock
    // then serializes the entire validate/check/append/force operation with every other process.
    private static synchronized <T> T withLedger(File path, Operation<T> operation) throws IOException {
        if (!path.isFile()) throw new IOException("Receipt ledger unavailable");
        try (RandomAccessFile storage = new RandomAccessFile(path, "rw")) {
            FileChannel file = storage.getChannel();
            file.lock();
            return operation.run(file, readPayload(file));
        } catch (OverlappingFileLockException unavailable) {
            throw new IOException("Receipt ledger lock unavailable", unavailable);
        }
    }

    private static byte[] readPayload(FileChannel file) throws IOException {
        long size = file.size();
        if (size < DIGEST_BYTES || size > (1L + MAX_RECEIPTS) * DIGEST_BYTES || size % DIGEST_BYTES != 0) {
            throw new IOException("Invalid receipt ledger size");
        }
        byte[] seal = new byte[DIGEST_BYTES];
        byte[] payload = new byte[(int) size - DIGEST_BYTES];
        read(file, seal);
        read(file, payload);
        if (!MessageDigest.isEqual(seal, checksum(payload, EMPTY))) throw new IOException("Invalid receipt ledger");
        return payload;
    }

    private static void read(FileChannel file, byte[] bytes) throws IOException {
        ByteBuffer buffer = ByteBuffer.wrap(bytes);
        while (buffer.hasRemaining()) {
            if (file.read(buffer) < 0) throw new EOFException();
        }
    }

    private static void write(FileChannel file, byte[] bytes) throws IOException {
        ByteBuffer buffer = ByteBuffer.wrap(bytes);
        while (buffer.hasRemaining()) file.write(buffer);
    }

    private static byte[] checksum(byte[] payload, byte[] addition) {
        MessageDigest digest = sha256();
        digest.update(FORMAT);
        digest.update(payload);
        return digest.digest(addition);
    }

    private static byte[] key(Scope scope, String occurrenceId) {
        // Length-prefix UTF-16 code units so opaque IDs cannot alias at delimiters or surrogate replacement.
        MessageDigest digest = sha256();
        for (String field : new String[] {scope.workspaceId(), scope.userId(), scope.deviceId(), occurrenceId}) {
            int length = field.length();
            for (int shift = 24; shift >= 0; shift -= 8) digest.update((byte) (length >>> shift));
            for (int i = 0; i < length; i++) {
                char unit = field.charAt(i);
                digest.update((byte) (unit >>> 8));
                digest.update((byte) unit);
            }
        }
        return digest.digest();
    }

    private static MessageDigest sha256() {
        try {
            return MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException impossible) {
            throw new AssertionError(impossible);
        }
    }
}
