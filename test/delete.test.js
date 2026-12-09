"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { canDeleteOpinion, deleteOpinion, lastAgentReply } = require("../src/comments");
const { ReviewStorage, importLegacy } = require("../src/storage");

function state(replies = []) {
    const note = { id: "note", revision: "revision", path: "outside.txt", fileId: "file",
        side: "new", start: 1, end: 1, text: "Review", replies };
    const version = { number: "v0001", range: { sourceCommit: "source", base: "base", head: "tree", headTree: "tree" },
        opinions: [note], extraFiles: ["outside.txt"], read: {}, clarifications: {}, summaries: {} };
    return { versions: [version], ongoing: { ...structuredClone(version), number: "on-going" } };
}

test("deletes an unreplied thread and all user-only reply copies while retaining other opinions", () => {
    for (const replies of [[], [{ author: "user", text: "My own reply" }]]) {
        const data = state(replies);
        data.ongoing.opinions.push({ id: "other", path: "other.txt", replies: [] });
        assert.equal(canDeleteOpinion(data, "note"), true);
        deleteOpinion(data, "note");
        assert.equal(data.ongoing.opinions.length, 1);
        assert.equal(data.versions[0].opinions.length, 0);
        assert.deepEqual(data.versions[0].extraFiles, []);
        assert.equal(data.deletedOpinions.note, true);
        assert.equal(canDeleteOpinion(data, "note"), false);
    }
});

test("any Agent reply in any version blocks deletion, including legacy replies and old revisions", () => {
    for (const reply of [
        { author: "agent", text: "Agent reply", revision: "old" },
        { requestId: "legacy-job", text: "Legacy Agent reply", revision: "old" },
    ]) {
        const data = state();
        data.versions[0].opinions[0].replies.push(reply, { author: "user", text: "My follow-up" });
        const before = structuredClone(data);
        assert.equal(canDeleteOpinion(data, "note"), false);
        assert.throws(() => deleteOpinion(data, "note"), /Agent/);
        assert.deepEqual(data, before);
    }
    assert.equal(lastAgentReply({ replies: [{ author: "user" }] }), undefined);
    const agent = { author: "agent", revision: "r" };
    assert.equal(lastAgentReply({ replies: [agent, { author: "user", revision: "later" }] }), agent);
});

test("legacy import keeps deletion markers and cannot revive deleted threads or replace their timeline", () => {
    const stale = state([{ author: "user", text: "Self reply" }]);
    const current = structuredClone(stale);
    deleteOpinion(current, "note");
    const imported = importLegacy(current, stale);
    assert.equal(imported.versions.length, 1);
    assert.equal(imported.ongoing.opinions.length, 0);
    assert.equal(imported.versions[0].opinions.length, 0);
    assert.equal(imported.deletedOpinions.note, true);
    const reverse = importLegacy(state(), imported);
    assert.equal(reverse.versions[0].opinions.length, 0);
    assert.equal(reverse.deletedOpinions.note, true);
});

test("rechecks replies when an Agent writes between the deletion read and commit", async t => {
    const parent = fs.realpathSync.native(os.tmpdir());
    const root = fs.mkdtempSync(path.join(parent, "review-delete-test-"));
    const filename = path.join(root, "reviews.sqlite");
    const first = new ReviewStorage([root], filename);
    const second = new ReviewStorage([root], filename);
    t.after(() => {
        first.dispose();
        second.dispose();
        assert.equal(path.dirname(root), parent);
        assert.match(path.basename(root), /^review-delete-test-/);
        fs.rmSync(root, { recursive: true, force: true });
    });
    await first.change("pair", () => ({ data: state() }));
    let release;
    let read;
    const gate = new Promise(resolve => { release = resolve; });
    const observed = new Promise(resolve => { read = resolve; });
    const removal = first.change("pair", async data => {
        read();
        await gate;
        deleteOpinion(data, "note");
        return { data };
    });
    await observed;
    await second.change("pair", data => {
        data.ongoing.opinions[0].replies.push({ author: "agent", text: "Arrived concurrently" });
        return { data };
    });
    release();
    await assert.rejects(removal, /Agent/);
    const saved = second.read("pair").data;
    assert.equal(saved.ongoing.opinions[0].replies.length, 1);
    assert.equal(saved.deletedOpinions, undefined);
});
