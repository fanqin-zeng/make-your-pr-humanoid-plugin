"use strict";

const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { git, resolve, compare, comparison, renamedPaths, digest } = require("./git");
const { blobDiff, moveAnchor } = require("./anchors");
const { pruneDeletedOpinions } = require("./comments");

const ongoingId = "on-going";

function nextNumber(stored) {
    const last = Number(stored.versions.at(-1)?.number.slice(1) || 0);
    stored.versionSequence = Math.max(last, stored.versionSequence || 0) + 1;
    return "v" + String(stored.versionSequence).padStart(4, "0");
}

function reviewVersions(stored) {
    const numbered = stored?.versions?.toReversed() || [];
    return stored?.ongoing ? [stored.ongoing, ...numbered] : numbered;
}

async function workingTree(repository, source, head, tree, knownPaths) {
    const active = await git(repository, ["symbolic-ref", "--quiet", "HEAD"]).catch(() => "");
    if (source !== active.trim()) return tree;
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "workspace-review-version-"));
    const index = path.join(directory, "index");
    const isolated = { env: { GIT_INDEX_FILE: index } };
    try {
        const additions = await git(repository, ["diff", "--cached", "--name-only", "--diff-filter=A", "-z", head, "--"]);
        await git(repository, ["read-tree", head], isolated);
        await git(repository, ["add", "-u", "--", ":/"], isolated);
        const extra = new Set([...additions.split("\0").filter(Boolean), ...knownPaths]);
        for (const name of extra) {
            const file = await fs.lstat(path.join(repository, name)).catch(error => {
                if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
                throw error;
            });
            if (file?.isFile() || file?.isSymbolicLink()) {
                await git(repository, ["add", "--", ":(literal)" + name], isolated);
            }
        }
        const captured = (await git(repository, ["write-tree"], isolated)).trim();
        if (head !== await resolve(repository, source)) throw new Error("快照生成时来源分支发生变化，请刷新比较。");
        return captured;
    } finally {
        await fs.unlink(index).catch(() => {});
        await fs.rmdir(directory).catch(() => {});
    }
}

function addedFiles(snapshot, list) {
    for (const name of list || []) {
        if (snapshot.files.some(file => file.path === name)) continue;
        snapshot.files.push({ id: digest(name).slice(0, 24), path: name, oldPath: null, status: "U",
            patch: "", rows: [], digest: digest("") });
    }
    return snapshot;
}

async function load(repository, target, source, version) {
    return addedFiles(await comparison(repository, target, source, version.range), version.extraFiles);
}

async function blobId(repository, object, file) {
    if (!file) return null;
    const entry = await git(repository, ["ls-tree", "-z", object, "--", ":(literal)" + file]);
    return entry.match(/^\d{6} blob ([a-f0-9]+)\t/)?.[1] || null;
}

function shiftRange(diff, start, end) {
    let shift = 0;
    let hasHunk = false;
    for (const hunk of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/gm)) {
        hasHunk = true;
        const position = Number(hunk[1]);
        const removed = Number(hunk[2] ?? 1);
        const added = Number(hunk[3] ?? 1);
        if (removed) {
            if (position + removed - 1 < start) shift += added - removed;
            else if (position <= end) return null;
        } else if (position < start) shift += added;
        else if (position < end) return null;
    }
    return hasHunk ? { start: start + shift, end: end + shift } : null;
}

function sidePath(file, side) {
    return side === "old" ? file.oldPath || file.path : file.path;
}

async function carry(repository, before, after, prior, { follow = false } = {}) {
    const opinions = [];
    const extraFiles = [];
    const renames = new Map();
    const blobs = new Map();
    const edits = new Map();
    function once(cache, key, action) {
        if (!cache.has(key)) cache.set(key, action());
        return cache.get(key);
    }

    for (const opinion of prior.opinions) {
        if (opinion.versionOnly) continue;
        const file = before.files.find(item => item.id === opinion.fileId);
        if (!file || !opinion.anchorBlob && !opinion.invalid && opinion.digest !== file.digest) continue;
        const { side } = opinion;
        const left = side === "old" ? before.base : before.head;
        const right = side === "old" ? after.base : after.head;
        const previousPath = sidePath(file, side);
        const renamed = await once(renames, side, () => renamedPaths(repository, left, right));
        const nextPath = renamed.get(previousPath) || previousPath;
        const [oldId, newId] = await Promise.all([
            opinion.anchorBlob || once(blobs, left + "\0" + previousPath, () => blobId(repository, left, previousPath)),
            once(blobs, right + "\0" + nextPath, () => blobId(repository, right, nextPath)),
        ]);
        let range = { start: opinion.start, end: opinion.end, invalid: opinion.invalid || false };
        let anchorBlob = newId || undefined;
        if (follow && opinion.live && newId) {
            // A dirty editor buffer remains the anchor when the disk snapshot refreshes.
            anchorBlob = oldId;
        } else if (follow && oldId && newId) {
            const diff = await once(edits, oldId + "\0" + newId, () => blobDiff(repository, oldId, newId));
            range = moveAnchor(opinion, oldId, newId, diff);
        } else if (opinion.invalid) {
            if (!follow) continue;
            range = { start: 0, end: 0, invalid: true };
        } else if (!oldId || !newId) {
            if (!follow) continue;
            range = { ...moveAnchor(opinion, oldId, oldId, ""), start: 0, end: 0, invalid: true };
            anchorBlob = oldId;
        } else if (oldId !== newId) {
            const diff = await once(edits, oldId + "\0" + newId, () =>
                blobDiff(repository, oldId, newId));
            range = diff ? shiftRange(diff, opinion.start, opinion.end) : range;
        }
        if (!range) continue;
        let current = after.files.find(item => sidePath(item, side) === nextPath);
        if (!current) {
            extraFiles.push(nextPath);
            addedFiles(after, [nextPath]);
            current = after.files.at(-1);
        }
        opinions.push({ ...structuredClone(opinion), ...range, anchorBlob,
            fileId: current.id, path: current.path, digest: current.digest });
    }
    const kept = new Map(after.files.map(file => [file.id, file.digest]));
    return {
        opinions, extraFiles,
        read: Object.fromEntries(Object.entries(prior.read).filter(([id]) => kept.has(id))),
        clarifications: Object.fromEntries(Object.entries(prior.clarifications).filter(([id, value]) => kept.get(id) === value.digest)),
        summaries: Object.fromEntries(Object.entries(prior.summaries || {}).filter(([id, value]) => kept.get(id) === value.digest)),
    };
}

async function pin(repository, ...objects) {
    for (const object of new Set(objects)) {
        await git(repository, ["update-ref", "refs/workspace-pr-review/objects/" + object, object]);
    }
}

function emptyAnnotations() {
    return { opinions: [], extraFiles: [], read: {}, clarifications: {}, summaries: {} };
}

function sameContent(left, right) {
    return left.base === right.base && (left.headTree || left.head) === (right.headTree || right.head);
}

async function copyAnnotations(repository, target, source, from, to) {
    if (!from.opinions.length && !Object.keys(from.read).length && !Object.keys(from.clarifications).length
        && !Object.keys(from.summaries || {}).length) return;
    const [before, after] = await Promise.all([
        load(repository, target, source, from), load(repository, target, source, to),
    ]);
    const mapped = await carry(repository, before, after, from);
    const relocated = new Map(mapped.opinions.map(note => [note.id, note]));
    const saved = new Map(to.opinions.map(note => [note.id, note]));
    for (const opinion of from.opinions) {
        const previous = saved.get(opinion.id);
        if (previous?.versionOnly) continue;
        const anchor = relocated.get(opinion.id) || previous || {
            ...opinion, start: 0, end: 0, invalid: true, anchorBlob: undefined,
        };
        const replies = new Map([...(previous?.replies || []), ...opinion.replies]
            .map(reply => [reply.requestId + "\0" + reply.revision, reply]));
        saved.set(opinion.id, {
            ...structuredClone(opinion), fileId: anchor.fileId, path: anchor.path, digest: anchor.digest,
            side: anchor.side, start: anchor.start, end: anchor.end, excerpt: anchor.excerpt,
            anchorBlob: anchor.anchorBlob, invalid: anchor.invalid || false,
            live: false,
            replies: [...replies.values()].sort((a, b) => (a.at || "").localeCompare(b.at || "")),
        });
    }
    to.opinions = [...saved.values()];
    to.extraFiles = [...new Set([...(to.extraFiles || []), ...mapped.extraFiles])];
    Object.assign(to.read, mapped.read);
    Object.assign(to.clarifications, mapped.clarifications);
    Object.assign(to.summaries ||= {}, mapped.summaries);
}

async function syncFixed(repository, target, source, stored) {
    const live = stored.ongoing;
    if (!live) return;
    const fixed = stored.versions.find(item => item.range.sourceCommit === live.range.sourceCommit);
    if (fixed) await copyAnnotations(repository, target, source, live, fixed);
    return fixed;
}

async function currentRange(repository, target, source, stored) {
    const [targetCommit, sourceCommit] = await Promise.all([resolve(repository, target), resolve(repository, source)]);
    const base = (await git(repository, ["merge-base", targetCommit, sourceCommit]).catch(() => "")).trim();
    if (!base) throw new Error("所选分支没有共同祖先，无法生成评阅 diff。");
    const delivery = stored.delivery;
    const legacyPaths = delivery && !delivery.commit && delivery.head === sourceCommit ? delivery.paths : [];
    const knownPaths = [...new Set([...legacyPaths, ...(stored.workingPaths || [])])];
    const committedTree = await resolve(repository, sourceCommit, "tree");
    const headTree = await workingTree(repository, source, sourceCommit, committedTree, knownPaths);
    return {
        targetCommit, base, head: headTree, headTree, sourceCommit,
        working: headTree !== committedTree, committedTree,
    };
}

async function migrateHistory(repository, target, source, stored) {
    if (!stored.versions) {
        stored.versions = [];
        if (Object.keys(stored.read || {}).length || Object.keys(stored.clarifications || {}).length || stored.opinions?.length) {
            const previous = await compare(repository, target, source);
            const range = {
                targetCommit: previous.targetCommit, base: previous.base, head: previous.head,
                headTree: await resolve(repository, previous.head, "tree"), sourceCommit: previous.head, working: false, legacy: true,
            };
            await pin(repository, range.sourceCommit, range.base);
            stored.versions.push({
                number: nextNumber(stored), range, at: new Date().toISOString(),
                read: stored.read || {}, clarifications: stored.clarifications || {}, opinions: stored.opinions || [],
            });
        }
        delete stored.read;
        delete stored.clarifications;
        delete stored.opinions;
    }

    for (const version of reviewVersions(stored)) {
        for (const [id, value] of Object.entries(version.clarifications || {})) {
            value.points = value.points.filter(point => point.side === "new");
            if (!value.points.length) delete version.clarifications[id];
        }
        for (const opinion of version.opinions || []) {
            if (opinion.mode === "memo") Object.assign(opinion, { start: 0, end: 0, invalid: true });
            delete opinion.mode;
        }
    }
    const last = stored.versions.at(-1);
    if (!last) return;
    if (!stored.ongoing) stored.ongoing = { ...structuredClone(last), number: ongoingId };
    if (!stored.versions.some(item => item.range.working)
        && new Set(stored.versions.map(item => item.range.sourceCommit)).size === stored.versions.length) return;

    const distinct = new Map();
    const aliases = new Map();
    stored.versionSequence = Math.max(stored.versionSequence || 0, Number(last.number.slice(1)));
    for (const old of stored.versions) {
        const { range } = old;
        let fixed = distinct.get(range.sourceCommit);
        if (!fixed) {
            fixed = old;
            if (range.working) {
                const tree = await resolve(repository, range.sourceCommit, "tree");
                fixed = { ...old, range: { ...range, head: tree, headTree: tree, working: false }, ...emptyAnnotations() };
                await pin(repository, range.sourceCommit, range.base, tree);
                await copyAnnotations(repository, target, source, old, fixed);
            }
            distinct.set(range.sourceCommit, fixed);
        } else {
            await copyAnnotations(repository, target, source, old, fixed);
            aliases.set(old.number, fixed.number);
        }
    }
    stored.versions = [...distinct.values()];
    for (const receipt of Object.values(stored.receipts || {})) {
        receipt.version = aliases.get(receipt.version) || receipt.version;
    }
}

async function refresh(repository, target, source, stored) {
    await migrateHistory(repository, target, source, stored);
    pruneDeletedOpinions(stored);
    const { committedTree, ...range } = await currentRange(repository, target, source, stored);
    const previous = stored.ongoing;
    const sameCommit = previous?.range.sourceCommit === range.sourceCommit;
    const fixed = stored.versions.find(item => item.range.sourceCommit === range.sourceCommit);
    let version;
    let snapshot;
    if (sameCommit && sameContent(previous.range, range)) {
        previous.range = range;
        version = previous;
        snapshot = await load(repository, target, source, version);
    } else {
        snapshot = await comparison(repository, target, source, range);
        const annotations = previous ? await carry(repository, await load(repository, target, source, previous), snapshot, previous,
            { follow: sameCommit })
            : emptyAnnotations();
        if (sameCommit) {
            const carried = new Map(annotations.opinions.map(note => [note.id, note]));
            annotations.opinions = previous.opinions.map(note => carried.get(note.id) || note);
            annotations.read = { ...previous.read, ...annotations.read };
            annotations.clarifications = { ...previous.clarifications, ...annotations.clarifications };
            annotations.summaries = { ...previous.summaries, ...annotations.summaries };
        }
        version = { number: ongoingId, range, at: new Date().toISOString(), ...annotations };
        await pin(repository, range.head, range.base);
        stored.ongoing = version;
    }

    const restored = !sameCommit && (fixed || stored.versions.findLast(item => sameContent(item.range, range)));
    if (restored) {
        const exact = await carry(repository, await load(repository, target, source, restored), snapshot, restored);
        const currentIds = new Set(version.opinions.map(note => note.id));
        for (const note of exact.opinions) {
            if (!currentIds.has(note.id)) {
                delete note.editRevision;
                version.opinions.push(note);
            }
        }
        version.extraFiles = [...new Set([...version.extraFiles, ...exact.extraFiles])];
        version.clarifications = { ...exact.clarifications, ...version.clarifications };
        version.summaries = { ...exact.summaries, ...version.summaries };
    }
    if (!fixed) {
        const committed = { ...range, head: committedTree, headTree: committedTree, working: false };
        const numbered = { number: nextNumber(stored), range: committed, at: version.at, ...emptyAnnotations() };
        await pin(repository, committed.sourceCommit, committed.targetCommit, committed.head, committed.base);
        await copyAnnotations(repository, target, source, version, numbered);
        stored.versions.push(numbered);
    }
    return { version, snapshot };
}

module.exports = { ongoingId, nextNumber, reviewVersions, refresh, load, syncFixed, shiftRange, blobId, currentRange };
