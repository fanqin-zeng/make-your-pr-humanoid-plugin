"use strict";

const host = acquireVsCodeApi();
const get = name => document.getElementById(name);
let state = {};
const automationFields = ["edit", "commit", "push"];

function automationValues() {
    return Object.fromEntries(automationFields.map(field => [field, get("auto-" + field).checked]));
}

function fill(select, options, selected, placeholder) {
    const matched = options.some(item => item.id === selected);
    const items = matched ? options : [{ id: "", label: placeholder }, ...options];
    select.replaceChildren(...items.map(item => {
        const option = document.createElement("option");
        option.value = item.id;
        option.textContent = item.label;
        return option;
    }));
    select.value = matched ? selected : "";
}

window.addEventListener("message", event => {
    if (event.data.type === "directory") get("directory").value = event.data.value;
    if (event.data.type !== "state") return;
    state = event.data.state;
    fill(get("repository"), state.repositories, state.repository, "没有 Git 仓库");
    fill(get("target"), state.refs, state.target, "选择目标分支");
    fill(get("source"), state.refs, state.source, "选择来源分支");
    get("mode").value = state.mode;
    fill(get("version"), state.versions, state.version, "暂无版本");
    for (const id of ["repository", "target", "source", "mode", "version", "discover", "refresh"]) get(id).disabled = state.busy;
    get("update-upstream").disabled = state.busy || !state.canUpdateUpstream;
    const directory = get("directory");
    if (document.activeElement !== directory && directory.dataset.saved !== state.directory) {
        directory.value = state.directory;
        directory.dataset.saved = state.directory;
    }
    directory.disabled = state.busy || !state.comparison;
    get("browse").disabled = directory.disabled;
    for (const field of automationFields) {
        const checkbox = get("auto-" + field);
        checkbox.checked = Boolean(state.automation[field]);
        checkbox.disabled = state.busy || !state.comparison || state.historical;
    }
    get("export").disabled = !state.ready || state.busy;
    get("export-clarifications").disabled = !state.clarificationReady || state.busy;
    get("waiting").hidden = !state.waiting;
    get("waiting").textContent = state.waiting ? state.waiting + " 项需求等待 Agent 回传" : "";
    get("status").dataset.kind = state.status.kind;
    get("status").textContent = state.status.text;
    get("comparison").hidden = !state.comparison;
    const conflicts = state.comparison?.conflicts || [];
    get("conflicts").hidden = !conflicts.length;
    get("conflicts").textContent = conflicts.length + " 个冲突文件 · " + conflicts.join("、");
    if (state.comparison) {
        const { target, base, head, working, count } = state.comparison;
        const left = state.mode === "base" ? "公共基点 " + base : "目标 " + target;
        get("comparison").textContent = left + " → " + (state.mode === "merge" ? "合并预览" : "来源")
            + " " + head + (working ? " · 工作树" : "") + " · " + count + " 个文件";
    }
});

function select(repository, target, source, targetExplicit) {
    host.postMessage({ type: "select", repository, target, source, targetExplicit });
}

get("repository").addEventListener("change", event => select(event.target.value));
get("target").addEventListener("change", event => select(state.repository, event.target.value, state.source, true));
get("source").addEventListener("change", event => select(state.repository, state.target, event.target.value));
get("mode").onchange = event => host.postMessage({ type: "mode", mode: event.target.value });
get("version").addEventListener("change", event => host.postMessage({ type: "version", version: event.target.value }));
get("discover").onclick = () => host.postMessage({ type: "discover" });
get("refresh").onclick = () => host.postMessage({ type: "refresh" });
get("update-upstream").onclick = () => host.postMessage({ type: "updateUpstream" });
for (const [index, field] of automationFields.entries()) {
    get("auto-" + field).addEventListener("change", event => {
        const checked = event.target.checked;
        const dependent = checked ? automationFields.slice(0, index) : automationFields.slice(index + 1);
        for (const name of dependent) get("auto-" + name).checked = checked;
        host.postMessage({ type: "automation", automation: automationValues() });
    });
}
get("browse").onclick = () => host.postMessage({ type: "browseDirectory", directory: get("directory").value });
get("export").onclick = () => host.postMessage({ type: "export", directory: get("directory").value, automation: automationValues() });
get("export-clarifications").onclick = () => host.postMessage({ type: "exportClarifications", directory: get("directory").value });
host.postMessage({ type: "ready" });
