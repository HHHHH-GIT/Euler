import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { importTs, makeTempDir, REPO_ROOT } from "./helpers.mjs";

const { TurnCheckpointStore } = await importTs(join(REPO_ROOT, "src", "main", "checkpoints.ts"));

test("revert preserves pre-existing >10 MiB file even after it shrinks <=10 MiB (including delta + disk reload)", async () => {
  const { dir, cleanup } = makeTempDir("ckpt-large");
  try {
    const workspace = join(dir, "workspace");
    const storeDir = join(dir, "store");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(storeDir, { recursive: true });

    const bigFile = join(workspace, "asset.bin");
    const smallFile = join(workspace, "readme.txt");
    const newFile = join(workspace, "new-dir", "created-later.txt");

    // Pre-existing 10.5 MiB binary + small text file
    writeFileSync(bigFile, Buffer.alloc(10.5 * 1024 * 1024, 0x41));
    writeFileSync(smallFile, "v1-initial", "utf8");

    const store = new TurnCheckpointStore(storeDir);

    // Turn 1 (full checkpoint)
    const cp1 = await store.capture(workspace, "session-test");
    store.bindEntry("session-test", "entry-1", cp1);

    // Turn 2 (delta checkpoint) — modify smallFile, bigFile still >10 MiB
    writeFileSync(smallFile, "v2-mid", "utf8");
    const cp2 = await store.capture(workspace, "session-test");
    store.bindEntry("session-test", "entry-2", cp2);
    await store.flush();

    // After Turn 2: bigFile shrinks to 1 KiB, smallFile changes to v3, newFile is created
    writeFileSync(bigFile, Buffer.alloc(1024, 0x42));
    writeFileSync(smallFile, "v3-after", "utf8");
    mkdirSync(join(workspace, "new-dir"), { recursive: true });
    writeFileSync(newFile, "should-be-removed", "utf8");

    // Reload from disk in a brand-new TurnCheckpointStore instance to test delta persistence
    const reloaded = new TurnCheckpointStore(storeDir);
    const preview = await reloaded.previewRestore("session-test", "entry-2", workspace);
    assert.equal(preview.hasCheckpoint, true, "previewRestore should find persisted delta checkpoint");
    assert.deepEqual(preview.toRestore, ["readme.txt"]);
    assert.deepEqual(preview.toDelete, ["new-dir/created-later.txt"]);
    assert.deepEqual(preview.skippedLarge, ["asset.bin"]);

    const report = await reloaded.restore("session-test", "entry-2", workspace);
    assert.ok(report, "restore should succeed");
    assert.equal(existsSync(bigFile), true, "Pre-existing >10 MiB file MUST NOT be deleted after shrinking");
    assert.equal(readFileSync(smallFile, "utf8"), "v2-mid", "Tracked file should be restored to v2");
    assert.equal(existsSync(newFile), false, "Newly created file after checkpoint should be removed");
    assert.equal(existsSync(join(workspace, "new-dir")), false, "Empty directory created after checkpoint should be cleaned up");
    assert.equal(report.skippedLargeFiles, 1);
    assert.deepEqual(report.restoredPaths, ["readme.txt"]);
    assert.deepEqual(report.deletedPaths, ["new-dir/created-later.txt"]);
  } finally {
    cleanup();
  }
});

test("revert restores modified and deleted files cleanly on Turn 1 checkpoint", async () => {
  const { dir, cleanup } = makeTempDir("ckpt-basic");
  try {
    const workspace = join(dir, "workspace");
    const storeDir = join(dir, "store");
    mkdirSync(workspace, { recursive: true });

    const a = join(workspace, "a.txt");
    const b = join(workspace, "b.txt");
    writeFileSync(a, "hello-a", "utf8");
    writeFileSync(b, "hello-b", "utf8");

    const store = new TurnCheckpointStore(storeDir);
    const cp1 = await store.capture(workspace, "s1");
    store.bindEntry("s1", "e1", cp1);

    writeFileSync(a, "mutated-a", "utf8");
    writeFileSync(join(workspace, "extra.txt"), "extra", "utf8");

    const report = await store.restore("s1", "e1", workspace);
    assert.ok(report);
    assert.equal(readFileSync(a, "utf8"), "hello-a");
    assert.equal(readFileSync(b, "utf8"), "hello-b");
    assert.equal(existsSync(join(workspace, "extra.txt")), false);
  } finally {
    cleanup();
  }
});
