package dev.klaxon.p0session;

import android.content.Context;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

public final class FixtureStore extends KeystoreSessionStore {
    public enum PublishBoundary { BEFORE_PUBLISH, AFTER_PUBLISH }

    @FunctionalInterface
    public interface PublishCheckpoint {
        void reached(PublishBoundary boundary) throws IOException;
    }

    private final Context context;
    private final PublishCheckpoint checkpoint;

    public FixtureStore(Context context) throws Exception {
        this(context, boundary -> {});
    }

    public FixtureStore(Context context, PublishCheckpoint checkpoint) throws Exception {
        super(context);
        this.context = context;
        this.checkpoint = checkpoint;
    }

    @Override
    protected void beforePublish(String owner) throws IOException {
        if (new File(context.getCacheDir(), "p0-discard-synced-stage").isFile()) {
            Files.delete(new File(context.getNoBackupFilesDir(), owner + ".bin.new").toPath());
        }
        checkpoint.reached(PublishBoundary.BEFORE_PUBLISH);
    }

    @Override
    protected void afterPublish() throws IOException {
        checkpoint.reached(PublishBoundary.AFTER_PUBLISH);
    }

    public byte[] marker(String owner, int generation) {
        return ("KLAXON-P0-INERT/" + owner + "/" + generation).getBytes(StandardCharsets.UTF_8);
    }

    public void seed(String owner) throws Exception {
        seed(owner, marker(owner, 1));
    }

    public void rotate(String owner, int generation) throws Exception {
        rotate(owner, marker(owner, generation));
    }
}
