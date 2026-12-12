"use strict";

const host = acquireVsCodeApi();
const get = name => document.getElementById(name);
const splitter = get("splitter");
const note = get("note");
let state = {};
let editingId;
let submitting = false;
const rendered = new Map();

function element(tag, text, className) {
    const value = document.createElement(tag);
    if (text !== undefined) value.textContent = text;
    if (className) value.className = className;
    return value;
}

function lineLabel(side, start, end) {
    return (side === "old" ? "旧版 " : state.file?.preview ? "来源 " : "新版 ") + start + (start === end ? "" : "–" + end) + " 行";
}

function rangeButton(fileId, range) {
    const button = element("button", lineLabel(range.side, range.start, range.end), "link");
    button.type = "button";
    const comparison = state.comparison;
    button.onclick = () => host.postMessage({
        type: "reveal", comparison, fileId, side: range.side, start: range.start, end: range.end,
    });
    return button;
}

function showDraft() {
    const selection = state.selection;
    get("selection").textContent = selection ? lineLabel(selection.side, selection.start, selection.end) : "请在新版选择行范围";
    get("send").textContent = editingId ? "保存意见" : "添加意见";
    get("discard").hidden = !editingId;
    get("send").disabled = submitting || !note.value.trim() || !(editingId || state.file && selection);
}

function thread(opinion, current) {
    const card = element("article", undefined, "thread");
    const header = element("div", undefined, "actions");
    if (opinion.invalid) header.append(element("span", "[原位置已失效]", "meta"));
    else if (current && !opinion.stale) header.append(rangeButton(state.file.id, opinion));
    else header.append(element("span", (current ? "" : opinion.path + " · ") +
        lineLabel(opinion.side, opinion.start, opinion.end), "meta"));
    if (opinion.stale && !opinion.invalid) header.append(element("span", "历史快照", "meta"));
    if (opinion.pending && !opinion.stale) header.append(element("span", state.updating ? "等待本轮回复" : "待 Agent 回复", "meta"));
    {
        const edit = element("button", "编辑", "link");
        edit.type = "button";
        edit.onclick = () => {
            editingId = opinion.id;
            note.value = opinion.text;
            showDraft();
            note.focus();
        };
        header.append(edit);
    }
    if (opinion.deletable) {
        const remove = element("button", "删除", "link");
        remove.type = "button";
        const comparison = state.comparison;
        remove.onclick = () => host.postMessage({ type: "deleteOpinion", comparison,
            opinionId: opinion.id, revision: opinion.revision });
        header.append(remove);
    }
    card.append(header, element("p", opinion.text));
    if ((opinion.stale || opinion.invalid) && opinion.excerpt) {
        const excerpt = element("details");
        const content = element("p");
        content.append(element("code", opinion.excerpt));
        excerpt.append(element("summary", "原评阅摘录"), content);
        card.append(excerpt);
    }
    for (const reply of opinion.replies) {
        const response = element("div", undefined, "reply");
        const time = new Date(reply.at).toLocaleString();
        const author = reply.author === "user" ? "我" : "Agent";
        response.append(element("strong", author + " · " + time + (reply.revision === opinion.revision ? "" : " · 编辑前")),
            element("p", reply.text));
        card.append(response);
    }
    return card;
}

function renderList(id, items, render, ...dependencies) {
    // Editor focus changes can send state between pointer down and click.
    const key = JSON.stringify([state.comparison, state.file?.id, items, ...dependencies]);
    if (rendered.get(id) === key) return;
    rendered.set(id, key);
    get(id).replaceChildren(...items.map(render));
}

window.addEventListener("message", event => {
    if (event.data.type === "deleted" && editingId === event.data.opinionId) {
        editingId = undefined;
        note.value = "";
        showDraft();
        return;
    }
    if (event.data.type === "submitted") {
        submitting = false;
        editingId = undefined;
        note.value = "";
        showDraft();
        return;
    }
    if (event.data.type === "submissionError") {
        submitting = false;
        showDraft();
        return;
    }
    if (event.data.type !== "state") return;
    if (state.draftKey && event.data.state.draftKey !== state.draftKey) {
        editingId = undefined;
        submitting = false;
        note.value = "";
    }
    state = event.data.state;
    get("file-name").textContent = [state.version, state.file?.path].filter(Boolean).join(" · ");
    get("preview").hidden = !state.file?.preview;
    get("open-source").hidden = Boolean(state.file?.sourceMissing);
    get("preview-info").textContent = (state.file?.conflict ? "合并冲突 · " : "") +
        (state.file?.sourceMissing ? "来源中没有此文件" : "只读合并预览 · 行号对应来源文件");
    const summary = get("change-summary");
    summary.classList.toggle("empty", !state.summary.length);
    summary.textContent = state.summary.length ? state.summary.join(" ")
        : !state.file ? "从左侧选择文件。"
            : !state.maxSentences ? "无文本行变更。" : "导出修改澄清需求后生成摘要。";
    get("form").hidden = !state.file;
    get("clarifications-empty").hidden = Boolean(state.points.length);
    get("clarifications-empty").textContent = state.file
        ? "可在左侧导出修改澄清需求。"
        : "";
    renderList("points", state.points, point => {
        const item = element("li");
        if (point.start) item.append(rangeButton(state.file.id, point));
        item.append(element("p", point.text));
        return item;
    });
    renderList("threads", state.opinions, opinion => thread(opinion, true), state.historical, state.updating);
    get("archived").hidden = !state.archived.length;
    renderList("old-threads", state.archived, opinion => thread(opinion, false), state.historical, state.updating);
    showDraft();
});

get("form").addEventListener("submit", event => {
    event.preventDefault();
    if (get("send").disabled) return;
    submitting = true;
    showDraft();
    host.postMessage({ type: "opinion", comparison: state.comparison, selection: state.selection, text: note.value, editingId });
});
get("open-source").onclick = () => host.postMessage({
    type: "openSource", comparison: state.comparison, fileId: state.file.id,
});
get("discard").onclick = () => {
    editingId = undefined;
    note.value = "";
    showDraft();
};
note.addEventListener("input", showDraft);

function resize(percent) {
    const top = Math.max(12, Math.min(72, percent));
    splitter.setAttribute("aria-valuenow", String(Math.round(top)));
    document.body.style.gridTemplateRows = "minmax(36px, " + top + "fr) 7px minmax(75px, " + (100 - top) + "fr)";
    host.setState({ top });
}
splitter.addEventListener("pointerdown", event => splitter.setPointerCapture(event.pointerId));
splitter.addEventListener("pointermove", event => {
    if (splitter.hasPointerCapture(event.pointerId)) resize(event.clientY * 100 / document.body.clientHeight);
});
splitter.addEventListener("keydown", event => {
    if (!["ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    resize(Number(splitter.getAttribute("aria-valuenow")) + (event.key === "ArrowUp" ? -2 : 2));
});
resize(host.getState()?.top || 20);
host.postMessage({ type: "ready" });
