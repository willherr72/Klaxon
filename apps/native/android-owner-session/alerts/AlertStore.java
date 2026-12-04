package dev.klaxon.v2.alerts;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.function.Function;

/**
 * The book's file in the app's private storage. Reminder titles are the owner's own text: they stay in this file,
 * which no other app can read and no backup takes, and never go to a log.
 */
final class AlertStore {
    /** One process holds the app, so one lock orders the planner's hand-overs, the alarm and the notification buttons. */
    private static final Object LOCK = new Object();
    private static final long MAX_BYTES = 8L * 1024 * 1024;
    private final File file;

    AlertStore(File directory) {
        file = new File(directory, "alerts.json");
    }

    /** Reads the book, lets the change work on it and saves it if it is different afterwards. */
    <T> T change(Function<AlertBook, T> change) {
        synchronized (LOCK) {
            AlertBook book = read();
            String before = book.json();
            T result = change.apply(book);
            String after = book.json();
            if (!after.equals(before)) write(after);
            return result;
        }
    }

    private AlertBook read() {
        try {
            if (!file.isFile() || file.length() > MAX_BYTES) return new AlertBook();
            return AlertBook.parse(new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8));
        } catch (IOException error) {
            return new AlertBook();
        }
    }

    /** The whole file is replaced in one step, so a process killed while saving leaves the previous book. */
    private void write(String json) {
        File directory = file.getParentFile();
        File staged = new File(directory, file.getName() + ".staged");
        try {
            if (!directory.isDirectory() && !directory.mkdirs()) throw new IOException("directory");
            try (FileOutputStream out = new FileOutputStream(staged)) {
                out.write(json.getBytes(StandardCharsets.UTF_8));
                out.getFD().sync();
            }
            Files.move(staged.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
        } catch (IOException error) {
            staged.delete();
            throw new IllegalStateException("alerts");
        }
    }
}
