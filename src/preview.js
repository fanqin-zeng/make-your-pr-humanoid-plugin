"use strict";

const { git, comparison, digest, namedChanges } = require("./git");
const { blobId, shiftRange } = require("./versions");
const { blobDiff } = require("./anchors");

const modes = { merge: "模拟合并", direct: "分支直接比较", base: "公共基点比较" };

async function simulate(snapshot) {
    const { repository, targetCommit, sourceCommit, working, head } = snapshot;
    let source = sourceCommit;
    if (working) {
        // merge-tree needs a commit. Give the isolated worktree snapshot its real parent, without updating a ref.
        const identity = { NAME: "PR Review", EMAIL: "review@example.invalid", DATE: "2000-01-01T00:00:00Z" };
        const env = {};
        for (const role of ["AUTHOR", "COMMITTER"]) {
            for (const [field, value] of Object.entries(identity)) env["GIT_" + role + "_" + field] = value;
        }
        source = (await git(repository, ["commit-tree", head, "-p", sourceCommit, "-m", "Review working tree"], { env })).trim();
    }
    let result;
    try {
        result = await git(repository, ["-c", "merge.conflictStyle=merge", "merge-tree", "--write-tree",
            "--name-only", "--no-messages", "-z", targetCommit, source]);
    } catch (error) {
        if (error.code !== 1 || !error.stdout) throw error;
        result = error.stdout;
    }
    const [tree, ...paths] = result.split("\0");
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tree)) throw new Error("Git 未返回有效的模拟合并结果。");
    return { tree, conflicts: new Set(paths.filter(Boolean)), source };
}

// Keep the version and annotations in source coordinates. Only the displayed trees change.
async function project(snapshot, mode) {
    const { repository, target, source, base, targetCommit, head } = snapshot;
    const view = { ...snapshot, original: snapshot, mode, left: base, right: head, conflicts: new Set() };
    if (mode === "base" || base === targetCommit) return view;
    view.left = targetCommit;
    if (mode === "merge") {
        const merge = await simulate(snapshot);
        view.right = merge.tree;
        view.conflicts = merge.conflicts;
        view.mergeSource = merge.source;
    }
    const [display, changes] = await Promise.all([
        comparison(repository, target, source, { base: view.left, head: view.right }),
        mode === "merge" ? git(repository, ["diff", "--name-status", "--find-renames", "-z",
            "--no-ext-diff", "--no-textconv", head, view.right, "--"]) : "",
    ]);
    const different = new Map(namedChanges(changes).map(change => [change.path, change]));
    const originals = new Map(snapshot.files.map(file => [file.path, file]));
    // A binary or modify/delete conflict may have retained exactly the target blob.
    for (const name of view.conflicts) {
        if (!display.files.some(file => file.path === name)) {
            display.files.push({ path: name, status: "M", rows: [], patch: "", digest: digest("") });
        }
    }
    view.files = display.files.map(file => {
        const change = different.get(file.path);
        const sourcePath = change?.oldPath || file.path;
        const original = originals.get(sourcePath);
        const conflict = view.conflicts.has(file.path);
        return {
            ...file, conflict, sourcePath, preview: conflict || Boolean(change),
            sourceMissing: change?.status === "A" || original?.status === "D" || (!change && file.status === "D"),
            id: original?.id || digest(sourcePath).slice(0, 24),
            viewDigest: file.digest, digest: original?.digest || digest(""),
        };
    });
    return view;
}

async function prepareMapping(snapshot, file) {
    if (!file.preview || file.mapping || file.sourceMissing) return;
    const [source, merged] = await Promise.all([
        blobId(snapshot.repository, snapshot.head, file.sourcePath),
        blobId(snapshot.repository, snapshot.right, file.path),
    ]);
    if (!source || !merged) {
        file.sourceMissing = !source;
        return;
    }
    const diff = await blobDiff(snapshot.repository, source, merged);
    file.mapping = {
        source, forward: diff,
        backward: diff.replace(/^@@ -([\d,]+) \+([\d,]+) @@/gm, "@@ -$2 +$1 @@"),
    };
}

function mapRange(file, range, direction) {
    if (!file.preview) return range;
    if (!file.mapping) return null;
    const diff = file.mapping[direction];
    return diff ? shiftRange(diff, range.start, range.end) : range;
}

module.exports = { modes, project, prepareMapping, mapRange };
