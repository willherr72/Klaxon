package dev.klaxon.v2.capture;

import android.content.Context;
import android.util.JsonReader;
import android.util.JsonToken;
import dev.klaxon.p0session.KeystoreSessionStore;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.IOException;
import java.io.StringReader;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.channels.FileLock;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.regex.Pattern;

/** One Keystore-protected capture per provider origin. The native provider supplies the slot and owner. */
public final class ProtectedCapture {
    public static final String BASE_SLOT = "planner-pending-capture-v1";
    private static final Pattern SLOT_NAME = Pattern.compile(BASE_SLOT + "(?:-[0-9a-f]{64})?");
    private static final String EMPTY = "null", ERROR = "unavailable", EXISTS = "pending-capture-exists";
    private static final int MAX_SEALED = 256 * 1024;
    private static final Pattern UUID = Pattern.compile(
            "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}");
    private static final String[] SCOPE = {"userId", "workspaceId", "workspacePublicId"};
    private static final String[] ENTRY = {"operationId", "publicId", "body"};

    private ProtectedCapture() {}

    private static void require(boolean condition) throws IOException {
        if (!condition) throw new IOException();
    }

    // JsonReader requires an explicit token check before nextString() to prevent numeric coercion.
    private static JSONObject fields(JsonReader reader, String[] expected) throws Exception {
        JSONObject value = new JSONObject();
        reader.beginObject();
        while (reader.hasNext()) {
            String name = reader.nextName();
            require((expected[0].equals(name) || expected[1].equals(name) || expected[2].equals(name))
                    && !value.has(name) && reader.peek() == JsonToken.STRING);
            value.put(name, reader.nextString());
        }
        reader.endObject();
        require(value.length() == expected.length);
        if (expected == SCOPE) {
            for (String name : SCOPE) {
                String id = value.getString(name);
                require(!id.isEmpty() && id.length() <= 128 && id.codePoints().noneMatch(c ->
                        Character.isWhitespace(c) || Character.isSpaceChar(c) || Character.isISOControl(c) || c == 0xfeff));
            }
        } else {
            String body = value.getString("body");
            require(UUID.matcher(value.getString("operationId")).matches() && UUID.matcher(value.getString("publicId")).matches()
                    && body.length() <= 32_768 && body.codePoints().anyMatch(c ->
                        !(Character.isSpaceChar(c) || c == 0xfeff || (c >= 9 && c <= 13))));
        }
        // Persist canonical strings without substituting malformed UTF-16 during UTF-8 encoding.
        for (String name : expected) require(value.getString(name).codePoints().noneMatch(c -> c >= 0xd800 && c <= 0xdfff));
        return value;
    }

    private static JSONObject parse(String json, String[] expected) throws Exception {
        require(json != null && json.length() <= (expected == SCOPE ? 4096 : MAX_SEALED));
        try (JsonReader reader = new JsonReader(new StringReader(json))) {
            JSONObject result = fields(reader, expected);
            require(reader.peek() == JsonToken.END_DOCUMENT);
            return result;
        }
    }

    private static boolean same(JSONObject a, JSONObject b, String[] names) throws Exception {
        for (String name : names) if (!a.getString(name).equals(b.getString(name))) return false;
        return true;
    }

    // Validate before delegating to KeystoreSessionStore, whose general-purpose read API also serves larger records.
    private static boolean boundedFile(Path path) throws IOException {
        if (Files.notExists(path, LinkOption.NOFOLLOW_LINKS)) return false;
        require(Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS) && Files.size(path) <= MAX_SEALED);
        return true;
    }

    private record Stored(JSONObject scope, JSONObject entry) {}
    private record Slot(boolean published, Stored capture) {}

    private static Slot load(KeystoreSessionStore store, Path home, String name) throws Exception {
        boolean base = boundedFile(home.resolve(name + ".bin"));
        boolean backup = boundedFile(home.resolve(name + ".bin.bak"));
        boolean stage = boundedFile(home.resolve(name + ".bin.new"));
        if (!base && !backup) {
            require(!stage && "no-key/no-file".equals(store.inventory(name)));
            return new Slot(false, null);
        }
        // This read authenticates the published file (or AtomicFile's legacy backup) without recovery writes.
        byte[] bytes = store.readForSignOut(name);
        require(bytes != null);
        String text = StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes)).toString();
        try (JsonReader reader = new JsonReader(new StringReader(text))) {
            reader.beginArray();
            Stored capture = reader.hasNext() ? new Stored(fields(reader, SCOPE), fields(reader, ENTRY)) : null;
            reader.endArray();
            require(reader.peek() == JsonToken.END_DOCUMENT);
            return new Slot(true, capture);
        }
    }

    @FunctionalInterface
    public interface StoreFactory {
        KeystoreSessionStore open(Context context) throws Exception;
    }

    public static String access(Context host, String expectedApplicationId, String name, String trustedOwner, String action,
            String scopeJson, String entryJson, String operationId) {
        return access(host, expectedApplicationId, name, trustedOwner, action, scopeJson, entryJson, operationId,
                KeystoreSessionStore::new);
    }

    public static String access(Context host, String expectedApplicationId, String name, String trustedOwner, String action, String scopeJson,
            String entryJson, String operationId, StoreFactory stores) {
        try {
            require(SLOT_NAME.matcher(name).matches() && expectedApplicationId.equals(host.getPackageName()) && trustedOwner != null
                    && !trustedOwner.isEmpty());
            boolean save = "save".equals(action), clear = "clear".equals(action);
            require(save || clear || "read".equals(action));
            JSONObject scope = parse(scopeJson, SCOPE);
            if (!scope.getString("userId").equals(trustedOwner)) return save ? ERROR : EMPTY;
            JSONObject entry = save ? parse(entryJson, ENTRY) : null;
            if (clear) require(operationId != null && UUID.matcher(operationId).matches());
            Path home = host.getNoBackupFilesDir().toPath();
            try (FileChannel channel = FileChannel.open(home.resolve(name + ".lock"), StandardOpenOption.CREATE,
                    StandardOpenOption.WRITE, LinkOption.NOFOLLOW_LINKS); FileLock lock = channel.tryLock()) {
                require(lock != null);
                KeystoreSessionStore store = stores.open(host);
                Slot slot = load(store, home, name);
                Stored old = slot.capture();
                boolean matches = old != null && same(old.scope(), scope, SCOPE);
                if (!save && !clear) return matches ? old.entry().toString() : EMPTY;
                if (save && old != null) {
                    if (!matches || !same(old.entry(), entry, ENTRY)) return EXISTS;
                } else if (save) {
                    byte[] bytes = new JSONArray().put(scope).put(entry).toString().getBytes(StandardCharsets.UTF_8);
                    if (slot.published()) store.rotate(name, bytes);
                    else store.seed(name, bytes);
                } else if (matches && old.entry().getString("operationId").equals(operationId)) {
                    // Commit a sealed empty record atomically, keeping the old capture intact on a failed clear.
                    store.rotate(name, "[]".getBytes(StandardCharsets.UTF_8));
                }
                // An idempotent retry also confirms a rename whose previous directory sync failed.
                store.syncNoBackupDirectory();
                return EMPTY;
            }
        } catch (Exception unavailable) {
            // The sealed bridge permits fixed status strings only. Platform/JSON exceptions can contain input.
            return ERROR;
        }
    }
}
