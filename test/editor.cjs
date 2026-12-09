"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");

const command = (name, ...args) => vscode.commands.executeCommand("workspacePrReview." + name, ...args);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(check, label) {
    for (let i = 0; i < 100; i++) {
        if (await check()) return;
        await delay(100);
    }
    throw new Error("Timed out " + label);
}

async function run() {
    const root = vscode.workspace.workspaceFolders[0].uri.fsPath;
    const log = path.join(path.dirname(root), "editor-result.json");
    const plugin = vscode.extensions.getExtension("workspace-tools.workspace-pr-review");
    const { git, resolve } = require(path.join(plugin.extensionPath, "src/git"));
    const events = [];
    const clipboard = await vscode.env.clipboard.readText();
    try {
        await git(root, ["init", "-b", "main"]);
        await git(root, ["config", "user.name", "Review Test"]);
        await git(root, ["config", "user.email", "review-test@example.invalid"]);
        const filename = path.join(root, "src", "live.txt");
        await fs.mkdir(path.dirname(filename));
        await fs.writeFile(filename, "base\nkeep\n");
        await fs.writeFile(path.join(root, "src", "deleted.txt"), "deleted\n");
        for (let i = 0; i < 40; i++) {
            const folder = path.join(root, "area-" + String(i).padStart(2, "0"), "nested", "leaf");
            await fs.mkdir(folder, { recursive: true });
            await fs.writeFile(path.join(folder, "changed.txt"), "base\n");
        }
        await git(root, ["add", "--", "."]);
        await git(root, ["commit", "-m", "Baseline"]);
        await git(root, ["update-ref", "refs/remotes/upstream/main", "HEAD"]);
        await git(root, ["switch", "-c", "feature"]);
        await fs.writeFile(filename, "feature\nkeep\n");
        await fs.unlink(path.join(root, "src", "deleted.txt"));
        for (let i = 0; i < 40; i++) {
            await fs.appendFile(path.join(root, "area-" + String(i).padStart(2, "0"), "nested", "leaf", "changed.txt"), "feature\n");
        }
        await git(root, ["commit", "-am", "Feature"]);
        const source = await resolve(root, "HEAD");
        const review = await plugin.activate();
        await review.discover();
        assert.equal(review.record.number, "on-going");
        const fixed = review.data.versions.at(-1).number;
        assert.equal(review.data.versions.length, 1);
        const file = review.snapshot.files.find(f => f.path === "src/live.txt");
        await command("openFile", file.id);
        const firstGroup = () => vscode.window.tabGroups.all.find(group => group.viewColumn === vscode.ViewColumn.One);
        const activeDiff = () => firstGroup()?.activeTab?.input;
        assert.ok(activeDiff() instanceof vscode.TabInputTextDiff);
        assert.equal(activeDiff().modified.scheme, "file");
        assert.equal(activeDiff().modified.fsPath, filename);
        assert.equal(activeDiff().original.scheme, "workspace-pr-review");
        assert.equal((await review.document(activeDiff().original)).trim(), "base\nkeep");
        events.push("Current checked-out on-going uses an editable working file on the right");
        let refreshed = 0;
        const selectComparison = review.select.bind(review);
        review.select = async (...args) => { refreshed++; return selectComparison(...args); };
        const repeatedOpen = performance.now();
        for (let i = 0; i < 3; i++) await command("openFile", file.id);
        assert.equal(refreshed, 0);
        events.push("Unchanged tree opens reused the comparison, average " + Math.round((performance.now() - repeatedOpen) / 3) + " ms");

        const document = await vscode.workspace.openTextDocument(activeDiff().modified);
        const edit = new vscode.WorkspaceEdit();
        edit.insert(document.uri, new vscode.Position(0, 0), "typed\n");
        assert.equal(await vscode.workspace.applyEdit(edit), true);
        assert.equal(document.isDirty, true);
        const token = review.snapshot.token;
        await review.addOpinion({ fileId: file.id, side: "new", start: 1, end: 1 }, "new line");
        assert.equal(review.record.opinions.at(-1).excerpt, "typed");
        assert.equal(await document.save(), true);
        await delay(1700);
        assert.equal(review.snapshot.token, token);
        assert.equal(review.record.opinions[0].live, false);
        assert.equal(review.data.versions.length, 1);
        assert.match(await fs.readFile(filename, "utf8"), /^typed\n/);
        events.push("Editing and saving keep the comparison and fixed version count unchanged");

        await vscode.commands.executeCommand("workspacePrReview.files.focus");
        let roots = review.files.getChildren();
        const src = roots.find(n => n.relative === "src");
        await review.fileTree.reveal(src, { expand: true, select: false, focus: false });
        await until(() => review.files.expanded.has(review.files.folderKey(src)), "native folder expand event");
        const srcIdentity = review.files.getTreeItem(src).id;
        const otherIdentity = review.files.getTreeItem(roots.find(n => n.relative === "area-00")).id;
        await command("refresh");
        assert.notEqual(review.snapshot.token, token);
        roots = review.files.getChildren();
        const freshSrc = roots.find(n => n.relative === "src");
        assert.equal(review.files.getTreeItem(freshSrc).id, srcIdentity);
        assert.equal(review.files.getTreeItem(freshSrc).collapsibleState, vscode.TreeItemCollapsibleState.Expanded);
        const other = roots.find(n => n.relative === "area-00");
        assert.equal(review.files.getTreeItem(other).id, otherIdentity);
        assert.equal(review.files.getTreeItem(other).collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
        assert.equal(review.data.versions.length, 1);
        events.push("Explicit refresh captures the saved edit and retains open and closed directory identities");

        const all = () => {
            const result = [];
            const visit = nodes => {
                for (const n of nodes) if (n.children) { result.push(n); visit(n.children); }
            };
            visit(review.files.getChildren());
            return result;
        };
        let updates = 0;
        const subscription = review.files.onDidChangeTreeData(() => updates++);
        const started = performance.now();
        await command("expandFolders");
        const expandMs = performance.now() - started;
        assert.equal(updates, 1);
        assert.ok(all().every(n => review.files.getTreeItem(n).collapsibleState === vscode.TreeItemCollapsibleState.Expanded));
        await delay(500);
        const collapseStart = updates;
        await command("collapseFolders");
        assert.equal(updates - collapseStart, 1);
        assert.ok(all().every(n => review.files.getTreeItem(n).collapsibleState === vscode.TreeItemCollapsibleState.Collapsed));
        subscription.dispose();
        events.push("Expanded and collapsed " + all().length + " directories with one provider update per action, expand command " + Math.round(expandMs) + " ms");

        const later = new vscode.WorkspaceEdit();
        later.insert(document.uri, new vscode.Position(0, 0), "second\n");
        await vscode.workspace.applyEdit(later);
        await document.save();
        const priorClick = review.snapshot.token;
        await command("openFile", file.id);
        assert.notEqual(review.snapshot.token, priorClick);
        assert.equal(review.data.versions.length, 1);
        await review.addOpinion({ fileId: file.id, side: "new", start: 2, end: 2 }, "Check the typed line");
        assert.ok(review.data.versions.at(-1).opinions.some(n => n.text === "Check the typed line"));
        await review.focusDetail(false);
        await review.reveal(file.id, "new", 2, 2);
        await until(() => vscode.window.activeTextEditor?.document.uri.scheme === "file", "right diff focus");
        assert.equal(vscode.window.activeTextEditor.document.uri.scheme, "file");
        assert.equal(vscode.window.activeTextEditor.selection.start.line, 1);
        await review.reveal(file.id, "old", 1, 1);
        await until(() => vscode.window.activeTextEditor?.document.uri.scheme === "workspace-pr-review", "left diff focus");
        assert.equal(vscode.window.activeTextEditor.document.uri.scheme, "workspace-pr-review");
        assert.equal(vscode.window.activeTextEditor.selection.start.line, 0);
        assert.equal(review.selection, null);
        await assert.rejects(review.addOpinion({ fileId: file.id, side: "old", start: 1, end: 1 }, "Old-side opinion"), /新版/);
        await review.copyPath(vscode.Uri.file(filename), "relative");
        assert.equal(await vscode.env.clipboard.readText(), "src/live.txt");
        events.push("File-tree click refreshes, opinions sync to the fixed version, both line links navigate and working-file paths copy");

        await review.selectVersion(fixed);
        assert.equal(activeDiff().modified.scheme, "workspace-pr-review");
        const fixedFile = review.snapshot.fileMap.get(file.id);
        assert.equal((await review.document(review.uri(fixedFile, "new"))).trim(), "feature\nkeep");
        await review.selectVersion("on-going");
        const deleted = review.snapshot.files.find(f => f.path === "src/deleted.txt");
        await review.openFile(deleted.id, true);
        assert.equal(activeDiff().modified.scheme, "workspace-pr-review");
        assert.equal(await review.document(activeDiff().modified), "");
        await git(root, ["switch", "-c", "alternate"]);
        await review.select(review.repository, "refs/remotes/upstream/main", "refs/heads/feature");
        await review.openFile(file.id, true);
        assert.equal(activeDiff().modified.scheme, "workspace-pr-review");
        assert.equal(await resolve(root, "refs/heads/feature"), source);
        events.push("Fixed versions, deleted files and non-checked-out source branches retain immutable snapshots");
        const title = plugin.packageJSON.contributes.menus["view/title"].filter(m => m.when.includes("workspacePrReview.files"));
        const expand = title.find(m => m.command.endsWith(".expandFolders"));
        const collapse = title.find(m => m.command.endsWith(".collapseFolders"));
        assert.equal(Number(collapse.group.split("@")[1]), Number(expand.group.split("@")[1]) + 1);
        await fs.writeFile(log, JSON.stringify({ status: "PASS", ide: vscode.env.appName, version: plugin.packageJSON.version, events }, null, 2));
    } catch (error) {
        await fs.writeFile(log, JSON.stringify({ status: "FAIL", ide: vscode.env.appName, events, error: error.stack }, null, 2));
        throw error;
    } finally {
        await vscode.env.clipboard.writeText(clipboard);
    }
}

module.exports = { run };
