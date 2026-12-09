"use strict";

const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { git } = require("./git");

function normalizeText(text) { return text.replace(/\r\n/g, "\n"); }

async function textBlob(repository, text) {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), "review-comment-"));
    const filename = path.join(folder, "buffer");
    try {
        await fs.writeFile(filename, normalizeText(text), "utf8");
        const blob = (await git(repository, ["hash-object", "-w", "--no-filters", "--", filename])).trim();
        await git(repository, ["update-ref", "refs/workspace-pr-review/objects/" + blob, blob]);
        return blob;
    } finally {
        await fs.unlink(filename).catch(() => {});
        await fs.rmdir(folder).catch(() => {});
    }
}

async function blobDiff(repository, before, after) {
    if (before === after) return "";
    return git(repository, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-cr-at-eol",
        "-U0", before, after, "--"]);
}

function followRange(diff, start, end) {
    let cursor = start;
    let shift = 0;
    const spans = [];
    for (const match of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
        const position = Number(match[1]);
        const removed = Number(match[2] ?? 1);
        const next = Number(match[3]);
        const added = Number(match[4] ?? 1);
        if (!removed) {
            if (position < start) shift += added;
            else if (position < end) {
                if (cursor <= position) spans.push([cursor + shift, position + shift]);
                spans.push([next, next + added - 1]);
                cursor = position + 1;
                shift += added;
            }
            continue;
        }
        const last = position + removed - 1;
        if (last < start) {
            shift += added - removed;
            continue;
        }
        if (position > end) break;
        if (cursor < position) spans.push([cursor + shift, Math.min(end, position - 1) + shift]);
        if (added) spans.push([next, next + added - 1]);
        cursor = Math.max(cursor, last + 1);
        shift += added - removed;
    }
    if (cursor <= end) spans.push([cursor + shift, end + shift]);
    if (!spans.length) return { start: 0, end: 0, invalid: true };
    return { start: spans[0][0], end: spans.at(-1)[1], invalid: false };
}

function moveAnchor(opinion, before, after, diff) {
    const history = { ...opinion.anchorHistory };
    const current = { start: opinion.start, end: opinion.end, invalid: Boolean(opinion.invalid) };
    if (before && !history[before]) history[before] = current;
    const next = history[after] || (opinion.invalid ? current : followRange(diff, opinion.start, opinion.end));
    if (after) history[after] = next;
    return { ...next, anchorBlob: after, anchorHistory: history };
}

module.exports = { normalizeText, textBlob, blobDiff, followRange, moveAnchor };
