"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { followRange, textBlob, blobDiff, normalizeText, moveAnchor } = require("../src/anchors");
const { git } = require("../src/git");

test("tracks inserted, replaced and partially deleted lines while invalidating an entirely deleted range", () => {
    const valid = (start, end) => ({ start, end, invalid: false });
    assert.deepEqual(followRange("", 3, 5), valid(3, 5));
    assert.deepEqual(followRange("@@ -1,0 +2,2 @@\n", 3, 5), valid(5, 7));
    assert.deepEqual(followRange("@@ -3,0 +4,2 @@\n", 3, 5), valid(3, 7));
    assert.deepEqual(followRange("@@ -5,0 +6,2 @@\n", 3, 5), valid(3, 5));
    assert.deepEqual(followRange("@@ -1,2 +0,0 @@\n", 3, 5), valid(1, 3));
    assert.deepEqual(followRange("@@ -4 +3,0 @@\n", 3, 5), valid(3, 4));
    assert.deepEqual(followRange("@@ -3,2 +2,0 @@\n", 3, 5), valid(3, 3));
    assert.deepEqual(followRange("@@ -4,2 +3,0 @@\n", 3, 5), valid(3, 3));
    assert.deepEqual(followRange("@@ -3,3 +2,0 @@\n", 3, 5), { start: 0, end: 0, invalid: true });
    assert.deepEqual(followRange("@@ -3,3 +3,2 @@\n", 3, 5), valid(3, 4));
    assert.deepEqual(followRange("@@ -1 +0,0 @@\n@@ -4,0 +4,2 @@\n", 3, 5), valid(2, 6));
    assert.equal(normalizeText("a\r\nb\r\n"), "a\nb\n");
});

test("stores unsaved text as a pinned blob and maps it without modifying the checkout or index", async t => {
    const parent = await fs.realpath(os.tmpdir());
    const root = await fs.mkdtemp(path.join(parent, "review-anchor-test-"));
    t.after(async () => {
        assert.equal(path.dirname(root), parent);
        assert.match(path.basename(root), /^review-anchor-test-/);
        await fs.rm(root, { recursive: true, force: true });
    });
    await git(root, ["init", "-b", "main"]);
    await git(root, ["config", "user.name", "Review Test"]);
    await git(root, ["config", "user.email", "review-test@example.invalid"]);
    await fs.writeFile(path.join(root, "file.txt"), "base\n");
    await git(root, ["add", "--", "file.txt"]);
    await git(root, ["commit", "-m", "Baseline"]);
    const beforeStatus = await git(root, ["status", "--porcelain=v1"]);
    const beforeIndex = await fs.readFile(path.join(root, ".git", "index"));
    const text = "one\ncomment start\ncomment end\nlast\n";
    const blob = await textBlob(root, text);
    assert.equal(blob, await textBlob(root, text.replaceAll("\n", "\r\n")));
    assert.equal((await git(root, ["rev-parse", "refs/workspace-pr-review/objects/" + blob])).trim(), blob);
    const shift = await textBlob(root, "inserted\n" + text);
    assert.deepEqual(followRange(await blobDiff(root, blob, shift), 2, 3), { start: 3, end: 4, invalid: false });
    const deleted = await textBlob(root, "one\nlast\n");
    assert.deepEqual(followRange(await blobDiff(root, blob, deleted), 2, 3), { start: 0, end: 0, invalid: true });
    let note = { start: 2, end: 3, invalid: false };
    note = moveAnchor(note, blob, deleted, await blobDiff(root, blob, deleted));
    assert.equal(note.invalid, true);
    note = JSON.parse(JSON.stringify(note));
    note = moveAnchor(note, deleted, blob, await blobDiff(root, deleted, blob));
    assert.deepEqual([note.start, note.end, note.invalid], [2, 3, false]);
    note = moveAnchor(note, blob, deleted, await blobDiff(root, blob, deleted));
    assert.deepEqual([note.start, note.end, note.invalid], [0, 0, true]);
    assert.equal(await git(root, ["status", "--porcelain=v1"]), beforeStatus);
    assert.deepEqual(await fs.readFile(path.join(root, ".git", "index")), beforeIndex);
    assert.equal(await fs.readFile(path.join(root, "file.txt"), "utf8"), "base\n");
});
