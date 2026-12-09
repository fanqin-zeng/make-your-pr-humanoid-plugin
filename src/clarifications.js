"use strict";

const submodule = /^(?:new file mode |deleted file mode |index [0-9a-f]+\.\.[0-9a-f]+ )160000\r?$/m;
const segmenter = new Intl.Segmenter("zh-CN", { granularity: "sentence" });
const summaryLimits = new WeakMap();

function summaryLimit(file) {
    if (!summaryLimits.has(file)) {
        const changed = submodule.test(file.patch) ? 0
            : file.rows.reduce((count, row) => count + Number(/^[+-]/.test(row.text)), 0);
        summaryLimits.set(file, Math.ceil(changed / 500));
    }
    return summaryLimits.get(file);
}

function summarySentences(texts, limit) {
    const sentences = new Set();
    if (!limit) return [];
    for (const text of texts) {
        for (const { segment } of segmenter.segment(text)) {
            const sentence = segment.trim();
            if (sentence) sentences.add(sentence);
            if (sentences.size === limit) return [...sentences];
        }
    }
    return [...sentences];
}

function pendingSummaries(files, summaries = {}) {
    return files.flatMap(file => {
        const maxSentences = summaryLimit(file);
        return maxSentences && summaries[file.id]?.digest !== file.digest
            ? [{ path: file.path, oldPath: file.oldPath, status: file.status, maxSentences }] : [];
    });
}

function newChangeRanges(file) {
    const required = new Set();
    let cursor;
    let boundary;
    for (const line of (file.patch || "").split("\n")) {
        const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
        if (hunk) {
            cursor = Number(hunk[1]);
            const count = Number(hunk[2] ?? 1);
            boundary = count ? cursor + count - 1 : cursor;
        } else if (cursor !== undefined) {
            if (line.startsWith("+")) required.add(cursor++);
            else if (line.startsWith("-")) required.add(Math.max(0, Math.min(cursor, boundary)));
            else if (line.startsWith(" ")) cursor++;
        }
    }
    const ranges = [];
    for (const line of [...required].sort((a, b) => a - b)) {
        const previous = ranges.at(-1);
        if (previous?.start > 0 && previous.end + 1 === line) previous.end = line;
        else ranges.push({ side: "new", start: line, end: line });
    }
    return ranges;
}

function missingRanges(required, points) {
    const ranges = points.filter(point => point.side === "new" && Number.isSafeInteger(point.start)
        && Number.isSafeInteger(point.end) && point.start >= 0 && point.end >= point.start
        && (point.start > 0 || point.end === 0))
        .sort((left, right) => left.start - right.start);
    const missing = [];
    let next = 0;
    let coveredThrough = -1;
    for (const range of required) {
        for (let line = range.start; line <= range.end; line++) {
            while (next < ranges.length && ranges[next].start <= line) {
                coveredThrough = Math.max(coveredThrough, ranges[next++].end);
            }
            if (line <= coveredThrough) continue;
            const previous = missing.at(-1);
            if (previous?.start > 0 && previous.end + 1 === line) previous.end = line;
            else missing.push({ side: "new", start: line, end: line });
        }
    }
    return missing;
}

function uncoveredFiles(files, annotations) {
    const missing = [];
    for (const file of files) {
        if (!file.rows.length || submodule.test(file.patch)) continue;
        const current = annotations[file.id];
        const points = current?.digest === file.digest ? current.points : [];
        const ranges = missingRanges(newChangeRanges(file), points);
        if (ranges.length) {
            const { path, oldPath, status, digest } = file;
            missing.push({ path, oldPath, status, digest, ranges });
        }
    }
    return missing;
}

function mergePoints(previous, incoming) {
    const unique = new Map();
    for (const point of [...previous, ...incoming]) {
        unique.set(JSON.stringify([point.side, point.start, point.end, point.text]), point);
    }
    return [...unique.values()];
}

module.exports = { newChangeRanges, uncoveredFiles, mergePoints, summaryLimit, summarySentences, pendingSummaries };
