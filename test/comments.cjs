"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");

async function run() {
    const root = vscode.workspace.workspaceFolders[0].uri.fsPath;
    const log = path.join(path.dirname(root), "comments-result.json");
    const plugin = vscode.extensions.getExtension("workspace-tools.workspace-pr-review");
    const { git } = require(path.join(plugin.extensionPath, "src/git"));
    const events = [];
    let review;
    try {
        await git(root, ["init", "-b", "main"]);
        await git(root, ["config", "user.name", "Review Test"]);
        await git(root, ["config", "user.email", "review-test@example.invalid"]);
        await git(root, ["config", "core.autocrlf", "true"]);
        const filename = path.join(root, "code.txt");
        await fs.writeFile(filename, "base\r\nalpha\r\nbeta\r\nomega\r\n");
        await fs.writeFile(path.join(root, "second.txt"), "another tracked file\n");
        await git(root, ["add", "--", "code.txt", "second.txt"]);
        await git(root, ["commit", "-m", "Baseline"]);
        await git(root, ["update-ref", "refs/remotes/upstream/main", "HEAD"]);
        await git(root, ["switch", "-c", "feature"]);
        const disk = "base\r\nfeature\r\nalpha\r\nbeta\r\nomega\r\n";
        await fs.writeFile(filename, disk);
        await git(root, ["commit", "-am", "Feature"]);
        const index = await fs.readFile(path.join(root, ".git", "index"));
        review = await plugin.activate();
        await review.discover();
        const fileId = review.snapshot.files[0].id;
        const fixed = review.data.versions[0].number;
        await review.openFile(fileId);
        await assert.rejects(review.addOpinion({ fileId, side: "old", start: 1, end: 1 }, "Old-side comment"), /新版/);
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(filename));
        assert.equal(document.eol, vscode.EndOfLine.CRLF);
        assert.equal(document.isDirty, false);
        let token = review.snapshot.token;
        const select = (start, end = start) => ({ fileId, side: "new", start, end });
        await review.addOpinion(select(3, 4), "Keep this comment and its reply");
        const firstId = review.record.opinions.at(-1).id;
        await review.updateRecord(record => {
            record.opinions.find(n => n.id === firstId).replies.push({
                requestId: "fixture", revision: record.opinions[0].revision, text: "Retained reply", at: new Date().toISOString(),
            });
        });
        const first = () => review.record.opinions.find(n => n.id === firstId);
        const fixedFirst = () => review.data.versions.find(v => v.number === fixed).opinions.find(n => n.id === firstId);
        assert.equal(first().start, 3);
        events.push("Unchanged CRLF worktree accepts a comment against an LF Git snapshot");

        const edit = async (range, text) => {
            const change = new vscode.WorkspaceEdit();
            change.replace(document.uri, range, text);
            assert.equal(await vscode.workspace.applyEdit(change), true);
            await review.flushDocumentEdits();
        };
        await edit(new vscode.Range(0, 0, 0, 0), "prefix\r\n");
        assert.equal(document.isDirty, true);
        assert.deepEqual([first().start, first().end, first().invalid], [4, 5, false]);
        assert.deepEqual([fixedFirst().start, fixedFirst().end], [3, 4]);
        await review.addOpinion(select(1), "Comment on unsaved prefix");
        const draftId = review.record.opinions.at(-1).id;
        assert.equal(review.record.opinions.at(-1).excerpt, "prefix");
        const fixedDraft = review.data.versions[0].opinions.find(n => n.id === draftId);
        assert.equal(fixedDraft.invalid, true);
        assert.equal(fixedDraft.start, 0);
        await fs.writeFile(path.join(root, "second.txt"), "tracked in the snapshot\n");
        await review.refreshDiff();
        assert.equal(review.record.opinions.find(n => n.id === draftId).invalid, false);
        assert.equal(review.record.opinions.find(n => n.id === draftId).start, 1);
        assert.equal(document.isDirty, true);
        token = review.snapshot.token;
        events.push("Unsaved edits accept comments and move on-going ranges while fixed anchors stay on committed text");

        await review.addOpinion(select(4, 5), "Unanswered note on deleted lines");
        await edit(new vscode.Range(3, 0, 4, 0), "");
        assert.deepEqual([first().start, first().end, first().invalid], [4, 4, false]);
        await edit(new vscode.Range(3, 0, 4, 0), "");
        assert.deepEqual([first().start, first().end, first().invalid], [0, 0, true]);
        assert.match(first().excerpt, /alpha/);
        assert.equal(first().replies[0].text, "Retained reply");
        const opinionRoot = review.allOpinions.getChildren().find(n => n.label === "on-going");
        const invalidNode = opinionRoot.children.flatMap(n => n.children).find(n => n.label === first().text);
        assert.match(invalidNode.description, /\[原位置已失效\]/);
        events.push("Partial deletion shrinks the range and full deletion shows [原位置已失效] with original excerpt and reply");

        await review.reveal(fileId, "new", 1, 1);
        for (const [command, expected] of [
            ["undo", [4, 4, false]], ["undo", [4, 5, false]],
            ["redo", [4, 4, false]], ["redo", [0, 0, true]],
        ]) {
            await vscode.commands.executeCommand(command);
            await review.flushDocumentEdits();
            assert.deepEqual([first().start, first().end, first().invalid], expected);
            assert.equal(first().replies[0].text, "Retained reply");
        }
        await assert.rejects(review.addOpinion(null, "Missing a line range"), /选择行范围/);
        assert.equal(review.snapshot.token, token);
        assert.equal(review.data.versions.length, 1);
        assert.equal(await fs.readFile(filename, "utf8"), disk);
        assert.deepEqual(await fs.readFile(path.join(root, ".git", "index")), index);
        events.push("Undo and redo restore saved anchor states including invalid ranges without changing replies or the Git index");

        await document.save();
        await review.refreshDiff();
        assert.equal(first().invalid, true);
        assert.equal(review.record.opinions.find(n => n.id === draftId).start, 1);
        assert.equal(review.data.versions.length, 1);
        await review.selectVersion(fixed);
        await review.addOpinion(select(2), "A comment scoped to the fixed version");
        assert.ok(review.record.opinions.at(-1).versionOnly);
        await review.addOpinion(null, "Fixed-only edit", firstId);
        await review.selectVersion("on-going");
        assert.equal(first().text, "Keep this comment and its reply");
        await review.addOpinion(select(1), "Another live comment");
        assert.equal(fixedFirst().text, "Fixed-only edit");
        assert.ok(!review.record.opinions.some(n => n.text === "A comment scoped to the fixed version"));
        events.push("Fixed versions retain independent comments across live synchronization");

        await edit(new vscode.Range(0, 0, 0, 0), "reopen\r\n");
        const draftBeforeReload = review.record.opinions.find(n => n.id === draftId);
        assert.equal(draftBeforeReload.start, 2);
        await review.flushDocumentEdits();
        review.clear();
        for (const storage of review.storages.values()) storage.dispose();
        review.storages.clear();
        review.snapshots.clear();
        await review.discover();
        await review.openFile(fileId);
        assert.equal(document.isDirty, true);
        assert.equal(review.record.opinions.find(n => n.id === draftId).start, 2);
        assert.equal(first().invalid, true);
        await review.reveal(fileId, "new", 1, 1);
        await vscode.commands.executeCommand("undo");
        await review.flushDocumentEdits();
        assert.equal(review.record.opinions.find(n => n.id === draftId).start, 1);
        await vscode.commands.executeCommand("redo");
        await review.flushDocumentEdits();
        assert.equal(review.record.opinions.find(n => n.id === draftId).start, 2);
        const job = await review.exportRequest(path.join(path.dirname(root), "requests"), {});
        assert.ok(job.request.opinions.some(n => n.invalid && n.start === 0));
        assert.ok(job.request.opinions.every(n => !("mode" in n)));
        const exported = job.request.opinions.find(n => n.id === draftId);
        assert.equal(exported.start, 2);
        assert.match(await git(root, ["show", exported.anchorBlob]), /^reopen\nprefix\n/);
        events.push("Reload preserves anchor history for undo and redo and exports anchored content for the Agent");
        await assert.rejects(review.deleteOpinion(firstId, first().revision), /Agent/);
        await review.addOpinion(select(1), "Delete this user-only thread");
        const removable = review.record.opinions.at(-1);
        const staleRevision = removable.revision;
        await review.addOpinion(null, "Updated before deletion", removable.id);
        await assert.rejects(review.deleteOpinion(removable.id, staleRevision), /已更改/);
        await review.updateRecord(record => {
            record.opinions.find(n => n.id === removable.id).replies.push({
                author: "user", requestId: "self-reply", revision: record.opinions.at(-1).revision,
                text: "My own follow-up", at: new Date().toISOString(),
            });
        });
        const current = review.record.opinions.find(n => n.id === removable.id);
        assert.equal(review.needsReply(current, false), true);
        const rootNode = review.allOpinions.getChildren().find(n => n.label === "on-going");
        const removableNode = rootNode.children.flatMap(n => n.children).find(n => n.opinionId === removable.id);
        const protectedNode = rootNode.children.flatMap(n => n.children).find(n => n.opinionId === firstId);
        assert.equal(removableNode.deletable, true);
        assert.equal(removableNode.children[0].description, "我");
        assert.equal(protectedNode.deletable, false);
        await vscode.commands.executeCommand("workspacePrReview.deleteOpinion", removableNode);
        assert.ok(review.data.versions.every(v => v.opinions.every(n => n.id !== removable.id)));
        assert.ok(!review.record.opinions.some(n => n.id === removable.id));
        await review.refreshDiff();
        assert.ok(!review.record.opinions.some(n => n.id === removable.id));
        events.push("Deletion rejects Agent replies and stale edits and removes user-only threads from every version without revival");

        await review.addOpinion(select(1), "Delete while waiting for the Agent");
        const waiting = review.record.opinions.at(-1);
        const pendingJob = await review.exportRequest(path.join(path.dirname(root), "requests"), {});
        await review.deleteOpinion(waiting.id, waiting.revision);
        await review.receiveResult(pendingJob, {
            status: "completed", sourceHead: pendingJob.request.sourceHead, changedPaths: [], commit: "", pushed: false,
            summary: "Fixture Agent response", clarifications: [],
            replies: pendingJob.request.opinions.map(n => ({ id: n.id, revision: n.revision,
                author: "user", text: "Agent response", handled: false })),
        });
        assert.ok(!review.record.opinions.some(n => n.id === waiting.id));
        const answered = review.record.opinions.find(n => n.id === draftId);
        assert.equal(answered.replies.at(-1).author, "agent");
        await assert.rejects(review.deleteOpinion(answered.id, answered.revision), /Agent/);
        events.push("A late Agent response cannot resurrect a deleted thread and is always recorded as an Agent reply");
        await fs.writeFile(log, JSON.stringify({ status: "PASS", version: plugin.packageJSON.version, events }, null, 2));
    } catch (error) {
        await fs.writeFile(log, JSON.stringify({ status: "FAIL", events, error: error.stack }, null, 2));
        throw error;
    } finally {
        review?.dispose();
    }
}

module.exports = { run };
