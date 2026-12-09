"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { newChangeRanges, uncoveredFiles } = require("../src/clarifications");
const { writeRequest, readResult } = require("../src/handoff");

function file(patch, status = "M") {
    return { id: "f", path: "file.py", status, digest: "d", patch, rows: [{ old: 1, new: 0, text: "-old" }] };
}

test("clarifications cover replacement and deletion changes using only new-side anchors", () => {
    const replacement = file("@@ -1,3 +1,3 @@\n a\n-old\n+new\n b\n");
    assert.deepEqual(newChangeRanges(replacement), [{ side: "new", start: 2, end: 2 }]);
    const before = file("@@ -1,3 +1,2 @@\n a\n-old\n b\n");
    const end = file("@@ -1,3 +1,2 @@\n a\n b\n-old\n");
    assert.deepEqual(newChangeRanges(before), [{ side: "new", start: 2, end: 2 }]);
    assert.deepEqual(newChangeRanges(end), [{ side: "new", start: 2, end: 2 }]);
    const deleted = file("@@ -1,2 +0,0 @@\n-a\n-b\n", "D");
    assert.deepEqual(newChangeRanges(deleted), [{ side: "new", start: 0, end: 0 }]);
    assert.equal(uncoveredFiles([replacement], { f: { digest: "d",
        points: [{ side: "old", start: 1, end: 10, text: "Old explanation" }] } }).length, 1);
    assert.deepEqual(uncoveredFiles([replacement], { f: { digest: "d",
        points: [{ side: "new", start: 2, end: 2, text: "New explanation" }] } }), []);
    assert.deepEqual(uncoveredFiles([deleted], { f: { digest: "d",
        points: [{ side: "new", start: 0, end: 0, text: "File deletion" }] } }), []);
});

test("exported clarification instructions and accepted results use only the new side", async t => {
    const parent = await fs.realpath(os.tmpdir());
    const root = await fs.mkdtemp(path.join(parent, "review-new-side-"));
    t.after(async () => {
        assert.equal(path.dirname(root), parent);
        assert.match(path.basename(root), /^review-new-side-/);
        await fs.rm(root, { recursive: true, force: true });
    });
    const job = await writeRequest(root, { purpose: "clarifications", actions: {}, opinions: [],
        clarificationFiles: [], summaryFiles: [], repository: root });
    const prompt = await fs.readFile(job.filename, "utf8");
    assert.ok(prompt.includes("side 固定为 new"));
    assert.ok(!/old 表示|每一侧|替换行的两侧|side 为 old 或 new|旧侧遇到/.test(prompt));
    const request = job.request;
    const result = { schema: "qoder-branch-review-result/v1", requestId: request.requestId,
        status: "completed", sourceHead: "a".repeat(40), changedPaths: [], commit: "", pushed: false,
        summary: "Done", replies: [], clarifications: [
            { path: "file.py", side: "new", start: 0, end: 0, blob: "", text: "[refactor] Remove file." },
        ] };
    assert.equal(readResult(JSON.stringify(result), request).clarifications[0].side, "new");
    result.clarifications[0].side = "old";
    assert.throws(() => readResult(JSON.stringify(result), request), /修改澄清/);
});
