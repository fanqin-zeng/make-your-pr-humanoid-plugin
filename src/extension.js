"use strict";

const { randomUUID } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const git = require("./git");
const preview = require("./preview");
const handoff = require("./handoff");
const changes = require("./changes");
const versions = require("./versions");
const anchors = require("./anchors");
const comments = require("./comments");
const { uncoveredFiles, mergePoints, summaryLimit, summarySentences, pendingSummaries } = require("./clarifications");
const { AllOpinions } = require("./opinions");
const { ReviewStorage, comparisonKey, importLegacy, reviewDatabase, snapshotKey } = require("./storage");

const id = "workspacePrReview";
const scheme = "workspace-pr-review";
const key = id + ".comparison";
const directoryKey = id + ".exportDirectory";
const modeKey = id + ".mode";
const layoutKey = id + ".fileLayout";
const flatContext = id + ".flatFiles";
const opinionsViewId = id + ".allOpinions";
const statusLabels = { A: "新增", C: "复制", D: "删除", M: "修改", R: "重命名", T: "类型变更", U: "行意见" };

function workspaceRoots() {
    return (vscode.workspace.workspaceFolders || [])
        .filter(item => item.uri.scheme === "file" || item.uri.scheme === "vscode-remote")
        .map(item => item.uri.fsPath);
}

function comparisonId(repository, target, source) {
    return git.digest([repository, target, source].join("\0"));
}

function editorRange(start, end) {
    return new vscode.Range(start - 1, 0, end - 1, 1);
}

function selectedLines(range) {
    const start = range.start.line + 1;
    const end = range.end.line + (range.end.character === 0 && range.end.line > range.start.line ? 0 : 1);
    return { start, end };
}

class Files {
    constructor(review) {
        this.review = review;
        this.flat = review.context.workspaceState.get(layoutKey) === "flat";
        this.expanded = new Set();
        this.expansionGeneration = 0;
        this.change = new vscode.EventEmitter();
        this.onDidChangeTreeData = this.change.event;
    }

    getChildren(node) {
        return node ? node.children || [] : this.roots || [];
    }

    getParent(node) { return node.parent; }

    folderKey(node) { return JSON.stringify([node.repository, node.relative]); }

    setExpanded(node, expanded) {
        if (!node.children) return;
        const key = this.folderKey(node);
        if (expanded) this.expanded.add(key);
        else this.expanded.delete(key);
    }

    expandAll(expanded) {
        if (this.flat) return;
        const visit = nodes => {
            for (const node of nodes) {
                if (!node.children) continue;
                this.setExpanded(node, expanded);
                visit(node.children);
            }
        };
        visit(this.getChildren());
        // New identities make the tree apply all requested states in one update.
        this.expansionGeneration++;
        this.change.fire();
    }

    reset() {
        const snapshot = this.review.snapshot;
        const root = { children: [] };
        for (const file of snapshot?.files || []) {
            const parts = file.path.split("/");
            let parent = root;
            for (const part of this.flat ? [] : parts.slice(0, -1)) {
                let folder = parent.children.find(item => item.children && item.label === part);
                if (!folder) {
                    const relative = parent.relative ? parent.relative + "/" + part : part;
                    folder = { label: part, relative, repository: snapshot.repository, children: [],
                        parent: parent === root ? undefined : parent };
                    parent.children.push(folder);
                }
                parent = folder;
            }
            parent.children.push({ label: parts.at(-1), relative: file.path, repository: snapshot.repository,
                file, parent: parent === root ? undefined : parent });
        }
        this.roots = root.children;
        this.change.fire();
    }

    getTreeItem(node) {
        const folderState = this.expanded.has(this.folderKey(node))
            ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed;
        const item = new vscode.TreeItem(node.label, node.children ? folderState : vscode.TreeItemCollapsibleState.None);
        item.id = JSON.stringify([node.repository, node.children ? "folder" : "file", node.relative, this.expansionGeneration]);
        item.contextValue = node.children ? "reviewFolder" : "reviewFile";
        if (node.children) {
            item.iconPath = vscode.ThemeIcon.Folder;
            item.tooltip = node.relative;
        } else {
            const { file } = node;
            const record = this.review.record?.read[file.id];
            const read = record === (file.viewDigest || file.digest) ? "已读" : record ? "待复看" : "未读";
            const count = this.review.opinions(file).length;
            const folder = this.flat && file.path.includes("/") ? path.posix.dirname(file.path) + " · " : "";
            item.description = folder + (file.conflict ? "⚠ 冲突" : statusLabels[file.status[0]]) + " · " + read + (count ? " · " + count + " 条意见" : "");
            item.tooltip = file.oldPath ? file.oldPath + " → " + file.path : file.path;
            item.resourceUri = this.review.uri(file, file.status[0] === "D" ? "old" : "new");
            item.command = { command: id + ".openFile", title: "打开 Diff", arguments: [file.id] };
        }
        return item;
    }

    dispose() { this.change.dispose(); }
}

class Review {
    constructor(context) {
        this.context = context;
        this.mode = context.workspaceState.get(modeKey, "merge");
        this.files = new Files(this);
        this.allOpinions = new AllOpinions(this);
        this.scanning = [];
        this.refs = [];
        this.status = { kind: "idle", text: "选择 Git 仓库以开始评阅" };
        this.snapshots = new Map();
        this.pending = 0;
        this.storages = new Map();
        this.pendingDocuments = new Map();
        this.documentBlobs = new Map();
        this.sharedTimer = setInterval(() => { void this.guard(() => this.refreshShared()); }, 1500);
        this.exports = new handoff.ResultWatcher(context.workspaceState,
            (job, result) => this.receiveResult(job, result),
            message => vscode.window.showWarningMessage("评阅回传：" + message),
            () => this.notify());
    }

    get isOngoing() { return Boolean(this.record && this.record === this.data?.ongoing); }

    async storage(repository) {
        const roots = workspaceRoots();
        const identity = JSON.stringify([repository, ...roots.sort()]);
        if (!this.storages.has(identity)) {
            const database = await reviewDatabase(repository);
            if (!this.storages.has(identity)) this.storages.set(identity, new ReviewStorage(roots, database));
        }
        return this.storages.get(identity);
    }

    legacy(repository, target, source, knownKey) {
        const legacyKey = knownKey || id + ".review." + comparisonId(repository, target, source);
        const stored = this.context.workspaceState.get(legacyKey);
        if (stored || !git.originTargets.includes(target)) return stored;
        const upstreamTarget = git.upstreamTargets[git.originTargets.indexOf(target)];
        return this.context.workspaceState.get(id + ".review." + comparisonId(repository, upstreamTarget, source));
    }

    notify() {
        const history = versions.reviewVersions(this.data);
        this.controls?.webview.postMessage({ type: "state", state: {
            repositories: this.scanning.map(item => ({ id: item, label: this.repositoryLabel(item) })),
            mode: this.mode, refs: this.refs, repository: this.repository, target: this.target, source: this.source,
            versions: history.map(item => ({ id: item.number, label: item.number === versions.ongoingId
                ? item.number : item.number + " · " + item.range.sourceCommit.slice(0, 7) })),
            version: this.record?.number, historical: Boolean(this.record && !this.isOngoing),
            status: this.status, ready: this.isOngoing && Boolean(this.snapshot?.files.length || this.record?.opinions.length),
            clarificationReady: this.isOngoing && this.snapshot.original.files.some(file => file.rows.length),
            directory: this.snapshot ? this.exportDirectory : "",
            waiting: Object.values(this.exports.pending).filter(job => job.storeKey === this.storeKey).length,
            automation: changes.automation(this.data?.automation),
            busy: this.busy,
            canUpdateUpstream: Boolean(this.hasUpstream && this.source),
            comparison: this.snapshot && {
                conflicts: [...this.snapshot.conflicts], target: this.snapshot.targetCommit.slice(0, 7), base: this.snapshot.base.slice(0, 7),
                head: this.snapshot.sourceCommit.slice(0, 7), working: this.snapshot.working, count: this.snapshot.files.length,
            },
        } });
        if (!this.detail) return;
        const file = this.currentFile;
        const clarification = file && this.record?.clarifications[file.id];
        const points = clarification?.digest === file?.digest ? (clarification?.points || []).filter(point => point.side === "new") : [];
        const storedSummary = file && this.record?.summaries?.[file.id];
        const sourceFile = file && this.snapshot.original.files.find(item => item.id === file.id);
        const maxSentences = sourceFile ? summaryLimit(sourceFile) : 0;
        const summary = storedSummary && storedSummary.digest === file.digest
            ? storedSummary.sentences : summarySentences(points.map(point => point.text), maxSentences);
        this.detail.webview.postMessage({ type: "state", state: {
            comparison: this.snapshot?.token || null,
            draftKey: this.snapshot && [this.reviewKey, this.record.number, this.snapshot.head].join("/"),
            version: this.record?.number, historical: Boolean(this.record && !this.isOngoing),
            file: file && { id: file.id, path: file.path, oldPath: file.oldPath,
                conflict: file.conflict, preview: file.preview, sourceMissing: file.sourceMissing },
            selection: this.selection,
            points, summary, maxSentences,
            opinions: file ? this.opinions(file).map(opinion => ({
                ...opinion, stale: opinion.digest !== file.digest,
                pending: comments.lastAgentReply(opinion)?.revision !== opinion.revision,
                deletable: comments.canDeleteOpinion(this.data, opinion.id),
            })) : [],
            archived: this.snapshot ? this.record.opinions.filter(opinion => !this.fileFor(opinion)).map(opinion => ({
                ...opinion, stale: true, pending: comments.lastAgentReply(opinion)?.revision !== opinion.revision,
                deletable: comments.canDeleteOpinion(this.data, opinion.id),
            })) : [],
            updating: Object.values(this.exports.pending).some(job => job.storeKey === this.storeKey),
        } });
    }

    repositoryLabel(repository) {
        const folder = vscode.workspace.workspaceFolders?.find(item => {
            const relative = path.relative(item.uri.fsPath, repository);
            return !relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative);
        });
        if (!folder) return repository;
        return path.relative(folder.uri.fsPath, repository) || folder.name;
    }

    async discover() {
        if (this.busy) return;
        const request = ++this.pending;
        this.loading = true;
        this.status = { kind: "busy", text: "正在扫描工作区的 Git 仓库…" };
        this.notify();
        const roots = workspaceRoots();
        try {
            const found = await git.repositories(roots);
            if (request !== this.pending) return;
            const depth = repository => this.repositoryLabel(repository).split(path.sep).length;
            this.scanning = found.sort((a, b) => depth(a) - depth(b) || a.localeCompare(b));
        } catch (error) {
            if (request === this.pending) {
                this.loading = false;
                this.status = { kind: "error", text: "扫描仓库失败。 " + error.message.slice(0, 280) };
                this.notify();
            }
            throw error;
        }
        if (request !== this.pending) return;
        if (!this.scanning.length) {
            this.loading = false;
            this.status = { kind: "idle", text: "当前工作区未找到 Git 仓库" };
            this.clear();
            this.notify();
            return;
        }
        const remembered = this.context.workspaceState.get(key);
        await this.select(this.scanning.includes(this.repository) ? this.repository
            : this.scanning.includes(remembered?.repository) ? remembered.repository : this.scanning[0]);
    }

    async select(repository, target, source, { preserveFocus = false, targetExplicit, reopenDiff = true } = {}) {
        if (this.exporting || this.receiving || this.updatingUpstream || !this.scanning.includes(repository)) return;
        await this.flushDocumentEdits();
        const request = ++this.pending;
        const previousFile = this.repository === repository ? this.currentFile?.path : null;
        const previousToken = this.snapshot?.token;
        const sameComparison = this.repository === repository && this.target === target && this.source === source;
        this.repository = repository;
        this.hasUpstream = false;
        this.loading = true;
        this.status = { kind: "busy", text: "正在生成分支比较…" };
        if (!sameComparison) this.clear();
        this.notify();
        try {
            const choices = await git.branches(repository);
            if (request !== this.pending) return;
            this.refs = choices.refs;
            this.hasUpstream = choices.hasUpstream;
            const remembered = this.context.workspaceState.get(key);
            const previous = remembered?.repository === repository ? remembered : undefined;
            const previousExplicit = previous?.targetExplicit
                ?? Boolean(previous?.target && !git.originTargets.includes(previous.target));
            const explicit = targetExplicit ?? (target && target !== previous?.target ? true : previousExplicit);
            target ||= explicit ? previous?.target : undefined;
            source ||= previous?.source;
            this.source = this.refs.some(ref => ref.id === source) ? source : choices.source;
            this.target = this.refs.some(ref => ref.id === target) ? target
                : choices.defaultTargets.find(ref => ref !== this.source);
            if (!this.target) {
                this.status = { kind: "idle", text: "请选择目标分支。默认优先使用本地已有的 upstream 主分支。" };
                return;
            }
            if (!this.source || this.source === this.target) {
                this.status = { kind: "idle", text: "请选择两个不同的分支" };
                return;
            }
            const selected = { repository, target: this.target, source: this.source };
            const storage = await this.storage(repository);
            if (request !== this.pending) return;
            const reviewKey = comparisonKey(repository, selected.target, selected.source);
            const storeKey = id + ".review." + comparisonId(repository, selected.target, selected.source);
            const legacy = this.legacy(repository, selected.target, selected.source, storeKey);
            const state = await storage.change(reviewKey, async stored => {
                const data = importLegacy(stored, legacy);
                const stamp = await git.changeStamp(repository, selected.target, selected.source, data.workingPaths);
                const result = await versions.refresh(repository, selected.target, selected.source, data);
                return { data, result: { ...result, stamp } };
            });
            const directory = await this.requestDirectory();
            if (request !== this.pending) return;
            const { version, snapshot, stamp } = state.result;
            const view = await preview.project(snapshot, this.mode);
            if (request !== this.pending) return;
            this.changeStamp = { reviewKey, ...stamp };
            this.storeKey = storeKey;
            this.reviewKey = reviewKey;
            this.activeStorage = storage;
            this.sharedRevision = state.revision;
            this.data = state.data;
            this.exportDirectory = directory;
            this.show(view, version, previousFile);
            await this.context.workspaceState.update(key, { ...selected, targetExplicit: explicit && selected.target === target });
            this.status = { kind: "idle", text: version.number + (snapshot.working ? " · 含未提交修改" : " · 分支快照") };
            if (reopenDiff && previousToken && previousToken !== view.token) await this.reopen(previousToken, preserveFocus);
        } catch (error) {
            if (request === this.pending) this.status = { kind: "error", text: "生成比较失败。 " + error.message.slice(0, 350) };
        } finally {
            if (request === this.pending) {
                this.loading = false;
                this.files.reset();
                this.notify();
            }
        }
    }

    async refreshDiff({ reopenDiff = true } = {}) {
        if (this.busy) return;
        await this.select(this.repository, this.target, this.source, { preserveFocus: true, reopenDiff });
    }

    async updateUpstream() {
        const { repository, source } = this;
        if (this.busy || !this.hasUpstream || !repository || !source) return;
        this.updatingUpstream = true;
        this.status = { kind: "busy", text: "正在拉取并检查上游主分支…" };
        this.notify();
        let update;
        try {
            update = await git.updateUpstream(repository, source);
        } catch (error) {
            this.status = { kind: "error", text: "拉取上游更新失败。 " + (error.stderr?.trim() || error.message).slice(0, 350) };
        } finally {
            this.updatingUpstream = false;
            this.notify();
        }
        if (!update) return;

        const { target, commit, blocked } = update;
        await this.select(repository, target, source, { preserveFocus: true, targetExplicit: false });
        if (!blocked) {
            if (this.status.kind !== "error") this.status = { kind: "success", text: "上游评阅目标已更新至 " + commit.slice(0, 12) + "。" };
        } else {
            const location = blocked.files.length ? "冲突文件：" + blocked.files.join("、") + "。" : "";
            const message = "上游评阅目标停在 " + commit.slice(0, 12) + "。提交 " + blocked.commit.slice(0, 12)
                + " 与来源分支冲突。" + location + "请在来源分支解决冲突后再拉取。";
            if (this.status.kind !== "error") this.status = { kind: "warning", text: message };
            const copy = "复制冲突提交";
            void vscode.window.showWarningMessage(message, copy).then(action => {
                if (action === copy) return vscode.env.clipboard.writeText(blocked.commit);
            });
        }
        this.notify();
    }

    async setMode(mode) {
        if (this.busy || !Object.hasOwn(preview.modes, mode) || mode === this.mode) return;
        await this.flushDocumentEdits();
        const previous = this.snapshot;
        this.loading = true;
        this.notify();
        try {
            const view = previous && await preview.project(previous.original, mode);
            if (this.snapshot !== previous) return;
            this.mode = mode;
            await this.context.workspaceState.update(modeKey, mode);
            if (view) {
                const file = view.files.find(item => item.id === this.currentFile?.id);
                this.show(view, this.record, file?.path);
                await this.reopen(previous.token, true);
            }
        } finally {
            this.loading = false;
            this.files.reset();
            this.notify();
        }
    }

    show(snapshot, version, filePath) {
        snapshot.token = git.digest([snapshot.repository, snapshot.target, snapshot.source, version.number,
            snapshot.mode, snapshot.left, snapshot.right, snapshot.head].join("\0")).slice(0, 24);
        snapshot.number = version.number;
        snapshot.fileMap = new Map(snapshot.files.map(file => [file.id, file]));
        this.snapshots.set(snapshot.token, snapshot);
        this.snapshot = snapshot;
        this.record = version;
        this.selection = null;
        this.currentFile = snapshot.files.find(file => file.path === filePath);
        this.updateAllOpinions();
    }

    async reopen(previousToken, preserveFocus = false) {
        const active = vscode.window.tabGroups.all.find(group => group.viewColumn === vscode.ViewColumn.One)?.activeTab;
        const wasReviewDiff = active?.input instanceof vscode.TabInputTextDiff && active.input.original.scheme === scheme
            && active.input.original.authority === previousToken;
        if (preserveFocus && !wasReviewDiff) return;
        if (this.currentFile) await this.openFile(this.currentFile.id, preserveFocus);
        else if (wasReviewDiff && !active.isDirty && active.isPreview) await vscode.window.tabGroups.close(active, true);
    }

    async selectVersion(number, { refreshOngoing = true } = {}) {
        if (this.busy || !this.snapshot) return;
        await this.flushDocumentEdits();
        await this.refreshShared();
        if (this.busy || !this.snapshot) return;
        const version = versions.reviewVersions(this.data).find(item => item.number === number);
        if (!version || version === this.record) return;
        if (refreshOngoing && version === this.data.ongoing) {
            await this.select(this.repository, this.target, this.source);
            await this.showAllOpinions();
            return;
        }
        this.loading = true;
        this.notify();
        try {
            const previousToken = this.snapshot.token;
            const snapshot = await versions.load(this.repository, this.target, this.source, version);
            this.show(await preview.project(snapshot, this.mode), version, this.currentFile?.path);
            this.status = { kind: "idle", text: this.isOngoing ? version.number + " · 当前快照" : "固定版本 " + version.number };
            await this.reopen(previousToken);
        } finally {
            this.loading = false;
            this.files.reset();
            this.notify();
        }
        await this.showAllOpinions();
    }

    clear() {
        this.snapshot = null;
        this.data = null;
        this.record = null;
        this.currentFile = null;
        this.selection = null;
        this.activeStorage = null;
        this.reviewKey = null;
        this.files.reset();
        this.updateAllOpinions();
    }

    updateAllOpinions() {
        this.allOpinions.refresh();
        const count = versions.reviewVersions(this.data).length;
        this.opinionsView.description = count ? count + " 个版本" : undefined;
        this.opinionsView.message = count ? undefined : "在左侧选择仓库和分支。";
    }

    async showAllOpinions(preserveFocus = true) {
        await vscode.commands.executeCommand(opinionsViewId + ".focus", { preserveFocus });
    }

    async expandAllOpinions() {
        const roots = this.allOpinions.getChildren();
        for (const version of roots.toReversed()) {
            if (roots !== this.allOpinions.getChildren()) return;
            if (!version.children.length) continue;
            await this.opinionsView.reveal(version, { expand: 3, select: false, focus: false });
        }
    }

    async revealOpinion(reviewKey, number, opinionId) {
        if (this.busy || !this.snapshot || reviewKey !== this.reviewKey) return;
        await this.selectVersion(number, { refreshOngoing: false });
        if (this.busy || reviewKey !== this.reviewKey || this.record?.number !== number) return;
        const opinion = this.record.opinions.find(item => item.id === opinionId);
        if (!opinion) return;
        if (!this.fileFor(opinion) && this.mode !== "base"
            && this.snapshot.original.files.some(file => file.id === opinion.fileId)) await this.setMode("base");
        const file = this.fileFor(opinion);
        if (file && opinion.invalid) {
            await this.openFile(file.id, true);
        } else if (file?.digest === opinion.digest) {
            await this.reveal(file.id, opinion.side, opinion.start, opinion.end);
        } else if (file) {
            await this.openFile(file.id, true);
        }
        await this.focusDetail(true);
    }

    async setFileLayout(flat) {
        this.files.flat = flat;
        this.files.reset();
        await this.context.workspaceState.update(layoutKey, flat ? "flat" : "tree");
        await vscode.commands.executeCommand("setContext", flatContext, flat);
    }

    async copyPath(target, format) {
        const location = target instanceof vscode.Uri ? this.locate(target) : null;
        const repository = location?.snapshot.repository || target?.repository;
        const relative = location?.file.path || target?.relative;
        if (!repository || !relative) return;
        const value = format === "name" ? path.posix.basename(relative)
            : format === "absolute" ? path.join(repository, relative) : relative;
        await vscode.env.clipboard.writeText(value);
    }

    async openWorkingFile(node) {
        if (!node?.file) return;
        const filename = path.join(node.repository, node.relative);
        const stat = await fs.stat(filename).catch(error => {
            if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
            throw error;
        });
        if (!stat?.isFile()) {
            void vscode.window.showWarningMessage("当前检出的工作树中找不到文件 " + node.relative);
            return;
        }
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(filename));
        await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.One });
    }

    uri(file, side, snapshot = this.snapshot) {
        const name = side === "old" ? file.oldPath || file.path : side === "source" ? file.sourcePath : file.path;
        return vscode.Uri.from({ scheme, authority: snapshot.token, path: "/" + name, query: side + "/" + file.id });
    }

    diffUri(file, side, snapshot = this.snapshot) {
        const working = side === "new" && !file.preview && snapshot.workingFiles?.get(file.id);
        return working || this.uri(file, side, snapshot);
    }

    sourceUri(file) {
        return this.snapshot.workingFiles?.get(file.id) || this.uri(file, file.preview ? "source" : "new");
    }

    sourceDirty(file) {
        const uri = this.snapshot.workingFiles?.get(file.id);
        return uri && vscode.workspace.textDocuments.some(doc => doc.isDirty && doc.uri.toString() === uri.toString());
    }

    async openSource(fileId, lines) {
        const snapshot = this.snapshot;
        const file = snapshot?.fileMap.get(fileId);
        if (!file?.preview || file.sourceMissing) return;
        await this.prepareWorkingFile(file, snapshot);
        if (this.snapshot !== snapshot) return;
        const uri = this.sourceUri(file);
        const document = await vscode.workspace.openTextDocument(uri);
        if (this.snapshot !== snapshot) return;
        if (uri.scheme === "file") {
            this.previewEditor = { uri: uri.toString(), snapshot, fileId };
            await this.syncDocument(document, snapshot, file);
        } else if (this.isOngoing) {
            void vscode.window.showInformationMessage("未检出当前来源版本，已打开只读来源快照。");
        }
        const editor = await vscode.window.showTextDocument(document, {
            viewColumn: vscode.ViewColumn.One, preview: false,
            selection: lines && document.validateRange(editorRange(lines.start, lines.end)),
        });
        this.selectEditor(editor);
    }

    async sourceSaved(document) {
        const edited = this.previewEditor;
        if (!edited || edited.uri !== document.uri.toString() || edited.snapshot !== this.snapshot || this.busy) return;
        await this.refreshDiff({ reopenDiff: false });
        if (this.previewEditor !== edited || this.mode !== "merge" || !this.isOngoing) return;
        const file = this.snapshot.fileMap.get(edited.fileId);
        if (file) {
            await this.prepareWorkingFile(file, this.snapshot);
            if (vscode.window.activeTextEditor?.document === document) this.selectEditor(vscode.window.activeTextEditor);
        }
        this.previewEditor = { ...edited, snapshot: this.snapshot };
    }

    async prepareWorkingFile(file, snapshot, checkedOut) {
        snapshot.workingFiles?.delete(file.id);
        if (snapshot.number !== versions.ongoingId || file.sourceMissing || file.status[0] === "D") return;
        if (checkedOut === undefined) {
            const active = (await git.git(snapshot.repository, ["symbolic-ref", "--quiet", "HEAD"]).catch(() => "")).trim();
            checkedOut = active === snapshot.source && await git.resolve(snapshot.repository, active) === snapshot.sourceCommit;
        }
        if (!checkedOut) return;
        const filename = path.join(snapshot.repository, file.sourcePath || file.path);
        const stat = await fs.lstat(filename).catch(error => {
            if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
            throw error;
        });
        if (stat?.isFile()) (snapshot.workingFiles ||= new Map()).set(file.id, vscode.Uri.file(filename));
    }

    locate(uri) {
        if (uri.scheme === "file") {
            const snapshot = this.snapshot;
            const entry = [...snapshot?.workingFiles || []].find(([, working]) => working.toString() === uri.toString());
            const file = entry && snapshot.fileMap.get(entry[0]);
            return file ? { snapshot, side: "new", file, present: true } : null;
        }
        if (uri.scheme !== scheme) return null;
        const snapshot = this.snapshots.get(uri.authority);
        const [side, fileId] = uri.query.split("/");
        const file = snapshot?.fileMap.get(fileId);
        if (side === "source" && file?.preview) return { snapshot, side: "new", file, present: !file.sourceMissing };
        if (!file || !["old", "new"].includes(side)) return null;
        return { snapshot, side, file, present: !(side === "old" && file.status[0] === "A" || side === "new" && file.status[0] === "D") };
    }

    async document(uri) {
        const location = this.locate(uri);
        if (!location?.present) return "";
        const { snapshot, file, side } = location;
        const source = uri.query.startsWith("source/");
        const trees = { repository: snapshot.repository, base: snapshot.left, head: source ? snapshot.head : snapshot.right };
        const entry = source ? { path: file.sourcePath, status: "M" } : file;
        let text = await git.blob(trees, entry, side).catch(() => file.patch);
        if (!source && file.conflict && side === "new") {
            const label = ref => ref.replace(/^refs\/(heads|remotes)\//, "");
            text = text.replaceAll("<<<<<<< " + snapshot.targetCommit, "<<<<<<< " + label(snapshot.target))
                .replaceAll(">>>>>>> " + snapshot.mergeSource, ">>>>>>> " + label(snapshot.source));
        }
        return text.includes("\0") ? "二进制文件\n\n" + file.patch : text;
    }

    selectEditor(editor, range = editor?.selection) {
        if (!editor || !range) return;
        const location = this.locate(editor.document.uri);
        if (!location || location.snapshot !== this.snapshot || !location.present) return;
        this.currentFile = location.file;
        const merged = editor.document.uri.scheme === scheme && editor.document.uri.query.startsWith("new/");
        const lines = merged ? preview.mapRange(location.file, selectedLines(range), "backward") : selectedLines(range);
        this.selection = location.side === "new" && lines
            ? { fileId: location.file.id, side: "new", ...lines, merged: merged && Boolean(location.file.preview) } : null;
        this.notify();
    }

    async focusDetail(preserveFocus = true) {
        if (this.detail) {
            this.detail.reveal(vscode.ViewColumn.Two, preserveFocus);
            return;
        }
        if (!vscode.window.tabGroups.all.some(group => group.viewColumn === vscode.ViewColumn.Two)) {
            await vscode.commands.executeCommand("workbench.action.focusFirstEditorGroup");
            await vscode.commands.executeCommand("workbench.action.newGroupRight");
        }
        const panel = vscode.window.createWebviewPanel(id + ".detail", "评阅详情",
            { viewColumn: vscode.ViewColumn.Two, preserveFocus }, { retainContextWhenHidden: true });
        panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, "media", "review.svg");
        await this.bind(panel, "detail");
    }

    async openTreeFile(fileId) {
        if (this.busy) return;
        const previous = this.snapshot?.fileMap.get(fileId);
        if (!previous) return;
        let stamp;
        if (this.isOngoing) {
            stamp = await git.changeStamp(this.repository, this.target, this.source, this.data.workingPaths);
            if (this.changeStamp?.reviewKey !== this.reviewKey || stamp.fingerprint !== this.changeStamp.fingerprint) {
                await this.refreshDiff({ reopenDiff: false });
                if (this.status.kind === "error") return;
                stamp = this.changeStamp;
            }
        }
        const file = this.snapshot?.files.find(file => file.path === previous.path || file.oldPath === previous.path);
        if (file) await this.openFile(file.id, false, stamp?.sourceActive);
        else void vscode.window.showInformationMessage("刷新后该文件已无评阅差异。 " + previous.path);
    }

    async openFile(fileId, preserveFocus = false, checkedOut) {
        const file = this.snapshot?.fileMap.get(fileId);
        if (!file) return;
        const snapshot = this.snapshot;
        await Promise.all([this.prepareWorkingFile(file, snapshot, checkedOut), preview.prepareMapping(snapshot, file)]);
        if (this.snapshot !== snapshot) return;
        const working = snapshot.workingFiles?.get(file.id);
        const document = working && await vscode.workspace.openTextDocument(working);
        if (document) await this.syncDocument(document, snapshot, file);
        this.currentFile = file;
        const side = file.status[0] === "D" ? "old" : "new";
        const first = file.rows.find(row => side === "new" ? row.new && row.text.startsWith("+") : row.old && row.text.startsWith("-"));
        const line = first?.[side] || file.rows.find(row => row[side])?.[side] || 1;
        const lines = preview.mapRange(file, { start: line, end: line }, "backward");
        this.selection = side === "new" && lines ? { fileId: file.id, side, ...lines, merged: Boolean(file.preview) } : null;
        const readDigest = file.viewDigest || file.digest;
        if (this.record.read[file.id] !== readDigest) await this.updateRecord(record => { record.read[file.id] = readDigest; });
        if (this.snapshot?.fileMap.get(fileId) !== file) return;
        this.notify();
        await vscode.commands.executeCommand("vscode.diff", this.uri(file, "old"), this.diffUri(file, "new"),
            file.path + " · " + this.record.number + " / " + preview.modes[snapshot.mode] + (file.conflict ? " · 冲突" : ""),
            { viewColumn: vscode.ViewColumn.One, preview: !document?.isDirty, preserveFocus });
        if (!preserveFocus && !this.detail?.visible) await this.focusDetail();
    }

    async reveal(fileId, side, start, end) {
        const snapshot = this.snapshot;
        const file = snapshot?.fileMap.get(fileId);
        if (!file || !["old", "new"].includes(side) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) return;
        if (!this.locate(this.uri(file, side, snapshot))?.present) return;
        const first = vscode.window.tabGroups.all.find(group => group.viewColumn === vscode.ViewColumn.One);
        const input = first?.activeTab?.input;
        if (!(input instanceof vscode.TabInputTextDiff) || input.original.toString() !== this.uri(file, "old", snapshot).toString()) {
            await this.openFile(fileId, true);
        }
        if (side === "new" && file.preview) {
            const mapped = preview.mapRange(file, { start, end }, "forward");
            if (!mapped || this.sourceDirty(file)) return this.openSource(file.id, { start, end });
            ({ start, end } = mapped);
        }
        const uri = this.diffUri(file, side, snapshot);
        await vscode.commands.executeCommand("workbench.action.focusFirstEditorGroup");
        await vscode.commands.executeCommand("workbench.action.compareEditor." + (side === "old" ? "focusSecondarySide" : "focusPrimarySide"));
        const editor = await this.visibleDiffEditor(uri)
            || await vscode.window.showTextDocument(uri, { viewColumn: vscode.ViewColumn.One, preview: true });
        if (this.snapshot !== snapshot) return;
        const range = editor.document.validateRange(editorRange(start, end));
        editor.selection = new vscode.Selection(range.start, range.end);
        editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
        this.selectEditor(editor, range);
    }

    async visibleDiffEditor(uri) {
        const value = uri.toString();
        const visible = () => [vscode.window.activeTextEditor, ...vscode.window.visibleTextEditors]
            .find(editor => editor?.document.uri.toString() === value);
        const editor = visible();
        if (editor) return editor;
        // The focus command can finish before the extension host receives the editor update.
        return new Promise(resolve => {
            const finish = editor => {
                clearTimeout(timeout);
                editors.dispose();
                active.dispose();
                resolve(editor);
            };
            const changed = () => {
                const editor = visible();
                if (editor) finish(editor);
            };
            const editors = vscode.window.onDidChangeVisibleTextEditors(changed);
            const active = vscode.window.onDidChangeActiveTextEditor(changed);
            const timeout = setTimeout(() => finish(visible()), 350);
        });
    }

    fileFor(opinion) {
        return this.snapshot?.fileMap.get(opinion.fileId)
            || this.snapshot?.files.find(file => file.oldPath === opinion.path);
    }

    opinions(file) {
        return this.record?.opinions.filter(opinion => this.fileFor(opinion) === file) || [];
    }

    async addOpinion(selection, text, editingId) {
        await this.flushDocumentEdits();
        if (!this.record) throw new Error("请先选择评阅版本。");
        if (typeof text !== "string" || !text.trim() || text.length > 8000) throw new Error("意见长度须为 1–8000 字符。");
        if (this.busy) throw new Error("请等评阅状态更新后再保存意见。");
        const file = this.snapshot?.fileMap.get(selection?.fileId);
        const previous = editingId && this.record?.opinions.find(opinion => opinion.id === editingId);
        if (editingId && !previous) throw new Error("找不到要编辑的意见。");
        if (previous) {
            await this.updateRecord(record => {
                const note = record.opinions.find(opinion => opinion.id === editingId);
                if (note?.revision !== previous.revision) throw new Error("此条意见已在另一窗口编辑，请重新查看。");
                note.text = text.trim();
                note.revision = randomUUID();
                if (!this.isOngoing) note.versionOnly = true;
            });
        } else {
            if (!file || selection?.side !== "new") throw new Error("请在新版中选择行范围后添加意见。");
            const { side } = selection;
            let { start, end } = selection;
            const location = this.locate(this.uri(file, side));
            if (!location?.present) throw new Error("此侧没有文件内容。");
            if (file.sourceMissing) throw new Error("来源分支中没有此文件。");
            const document = await vscode.workspace.openTextDocument(this.sourceUri(file));
            const anchorBlob = await this.documentBlob(document);
            if (selection.merged && file.preview && file.mapping?.source !== anchorBlob) {
                const diff = await anchors.blobDiff(location.snapshot.repository, file.mapping.source, anchorBlob);
                const mapped = diff ? versions.shiftRange(diff, start, end) : { start, end };
                if (!mapped) throw new Error("来源文件中这几行已改变，请在来源文件中重新选择行范围。");
                ({ start, end } = mapped);
            }
            if (this.busy || this.snapshot !== location.snapshot) throw new Error("比较已切换，请重新选择行范围。");
            if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end > document.lineCount) {
                throw new Error("意见行范围不在文件内。");
            }
            const last = Math.min(end, start + 24) - 1;
            const excerpt = document.getText(new vscode.Range(start - 1, 0, last, document.lineAt(last).text.length)).slice(0, 3500);
            const note = {
                id: randomUUID(), revision: randomUUID(), path: file.sourcePath || file.path, fileId: file.id, side, start, end,
                anchorBlob, versionOnly: !this.isOngoing, digest: file.digest, excerpt,
                live: side === "new" && document.uri.scheme === "file" && document.isDirty,
                text: text.trim(), createdAt: new Date().toISOString(), replies: [],
            };
            await this.updateRecord(record => {
                if (!location.snapshot.original.files.some(item => item.id === file.id)) {
                    record.extraFiles = [...new Set([...(record.extraFiles || []), note.path])];
                }
                record.opinions.push(note);
            });
            if (document.uri.scheme === "file") this.documentChanged(document);
        }
    }

    documentChanged(document) {
        const location = this.isOngoing && this.locate(document.uri);
        if (!location || document.uri.scheme !== "file") return;
        this.pendingDocuments.set(document.uri.toString(), { document, ...location });
        clearTimeout(this.documentTimer);
        this.documentTimer = setTimeout(() => { void this.guard(() => this.flushDocumentEdits()); }, 180);
    }

    async deleteOpinion(opinionId, revision, number = this.record?.number, reviewKey = this.reviewKey) {
        if (this.busy) throw new Error("请等评阅状态更新后再删除意见。");
        if (!this.snapshot || reviewKey !== this.reviewKey) throw new Error("请选择该意见所属的评阅。");
        await this.flushDocumentEdits();
        await this.updateRecord((_, data) => {
            const version = versions.reviewVersions(data).find(item => item.number === number);
            const opinion = version?.opinions.find(item => item.id === opinionId);
            if (!opinion) throw new Error("找不到要删除的评阅意见。");
            if (revision && opinion.revision !== revision) throw new Error("此意见已更改，请重新查看后删除。");
            comments.deleteOpinion(data, opinionId);
        }, false, false);
    }

    async flushDocumentEdits() {
        clearTimeout(this.documentTimer);
        const pending = [...this.pendingDocuments.values()];
        this.pendingDocuments.clear();
        const sync = (this.documentSync || Promise.resolve()).then(async () => {
            for (const { document, snapshot, file } of pending) {
                if (this.snapshot === snapshot && this.isOngoing) await this.syncDocument(document, snapshot, file);
            }
        });
        this.documentSync = sync.catch(() => {});
        return sync;
    }

    async syncDocument(document, snapshot, file) {
        if (!this.isOngoing || this.snapshot !== snapshot || !this.record.opinions.some(note =>
            note.fileId === file.id && note.side === "new")) return;
        const blob = await this.documentBlob(document);
        if (this.snapshot !== snapshot || !this.isOngoing) return;
        const opinions = this.record.opinions.filter(note => note.fileId === file.id && note.side === "new");
        if (opinions.every(note => note.anchorBlob === blob && note.live === document.isDirty)) return;
        const diffs = new Map();
        await this.updateRecord(async record => {
            for (const note of record.opinions) {
                if (note.fileId !== file.id || note.side !== "new") continue;
                if (!note.anchorBlob && note.digest !== file.digest) continue;
                const previous = note.anchorBlob || await versions.blobId(snapshot.repository, snapshot.head, file.sourcePath || file.path);
                if (previous && previous !== blob) {
                    if (!diffs.has(previous)) diffs.set(previous, await anchors.blobDiff(snapshot.repository, previous, blob));
                    Object.assign(note, anchors.moveAnchor(note, previous, blob, diffs.get(previous)));
                }
                note.anchorBlob = blob;
                note.live = document.isDirty;
            }
        }, true, false);
    }

    async documentBlob(document) {
        const key = document.uri.toString();
        const cached = this.documentBlobs.get(key);
        if (cached?.document === document && cached.version === document.version) return cached.blob;
        const version = document.version;
        const blob = await anchors.textBlob(this.repository, document.getText());
        this.documentBlobs.set(key, { document, version, blob });
        return blob;
    }

    async updateRecord(change, ongoingOnly = false, syncFixed = true) {
        const { activeStorage: storage, reviewKey, record, snapshot } = this;
        if (!storage || !record) throw new Error("请先生成分支比较。");
        const updated = await storage.change(reviewKey, async data => {
            const version = versions.reviewVersions(data).find(item => item.number === record.number
                && snapshotKey(item.range) === snapshotKey(record.range));
            if (!version || ongoingOnly && version !== data.ongoing) {
                throw new Error("评阅版本已切换，请重新打开当前评阅。");
            }
            await change(version, data);
            if (syncFixed && version === data.ongoing && (!isDeepStrictEqual(version.opinions, record.opinions)
                || !isDeepStrictEqual(version.clarifications, record.clarifications))) {
                await versions.syncFixed(snapshot.repository, snapshot.target, snapshot.source, data);
            }
            return { data };
        });
        if (this.activeStorage === storage && this.reviewKey === reviewKey) await this.adoptShared(updated);
    }

    async adoptShared(state) {
        const { activeStorage: storage, reviewKey, record, snapshot: previous } = this;
        if (!previous || !state.data?.versions?.length || state.revision <= this.sharedRevision) return;
        const history = versions.reviewVersions(state.data);
        const sameSnapshot = item => snapshotKey(item.range) === snapshotKey(record.range);
        const version = (this.isOngoing ? state.data.ongoing
            : history.find(item => item.number === record.number && sameSnapshot(item))
                || state.data.versions.find(item => item.range.sourceCommit === record.range.sourceCommit))
            || history[0];
        const changed = version.number !== record.number || !isDeepStrictEqual(version.range, record.range)
            || !isDeepStrictEqual(version.extraFiles, record.extraFiles);
        const snapshot = changed && await preview.project(
            await versions.load(previous.repository, previous.target, previous.source, version), this.mode);
        if (this.activeStorage !== storage || this.reviewKey !== reviewKey || this.snapshot !== previous
            || state.revision <= this.sharedRevision) return;
        this.data = state.data;
        this.sharedRevision = state.revision;
        if (changed) {
            this.show(snapshot, version, this.currentFile?.path);
            this.status = { kind: "idle", text: version.number + (this.isOngoing
                ? snapshot.working ? " · 含未提交修改" : " · 分支快照" : " · 固定版本") };
            if (previous.token !== snapshot.token) await this.reopen(previous.token, true);
        } else {
            this.record = version;
            this.updateAllOpinions();
        }
        this.files.reset();
        this.notify();
    }

    async refreshShared() {
        const { activeStorage: storage, reviewKey } = this;
        if (!storage || this.busy || this.syncing || storage.revision(reviewKey) === this.sharedRevision) return;
        this.syncing = true;
        try {
            await this.adoptShared(storage.read(reviewKey));
        } finally {
            this.syncing = false;
        }
    }

    needsReply(opinion, edit) {
        return comments.lastAgentReply(opinion)?.revision !== opinion.revision || (edit && opinion.editRevision !== opinion.revision);
    }

    get busy() { return Boolean(this.loading || this.exporting || this.receiving || this.updatingUpstream); }

    async requestDirectory(input) {
        const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || this.repository || this.context.storageUri?.fsPath;
        const isQoder = /^qoder(?:-|$)/i.test(vscode.env.uriScheme);
        const vscodeDirectory = path.join(root, ".vscode-review", "requests");
        const qoderDirectory = path.join(root, ".qoder-review", "requests");
        const locations = [vscodeDirectory, qoderDirectory];
        const compare = value => process.platform === "win32" ? value.toLowerCase() : value;
        const value = typeof input === "string" ? input.trim() : undefined;
        const typed = value && path.resolve(root, value);
        if (typed && compare(typed) !== compare(this.exportDirectory || "")) return typed;

        const saved = this.context.workspaceState.get(directoryKey);
        if (value !== "" && saved && !locations.some(item => compare(item) === compare(saved))) return saved;
        for (const location of locations) {
            const folder = await fs.stat(path.dirname(location)).catch(() => null);
            if (folder?.isDirectory()) return location;
        }
        return isQoder ? qoderDirectory : vscodeDirectory;
    }

    async browseDirectory(input) {
        if (this.busy || !this.snapshot) return;
        const picked = await vscode.window.showOpenDialog({
            canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
            defaultUri: vscode.Uri.file(await this.requestDirectory(input)), title: "选择评阅需求保存目录",
        });
        if (!picked?.length) return;
        await this.context.workspaceState.update(directoryKey, picked[0].fsPath);
        this.exportDirectory = picked[0].fsPath;
        this.controls?.webview.postMessage({ type: "directory", value: picked[0].fsPath });
        this.notify();
    }

    async exportRequest(input, requested, purpose = "review") {
        await this.flushDocumentEdits();
        if (!this.isOngoing || this.busy) return;
        await this.refreshShared();
        if (!this.isOngoing || this.busy) return;
        const { repository, source, target, sourceCommit, head, base, targetCommit } = this.snapshot;
        const clarificationOnly = purpose === "clarifications";
        const actions = changes.automation(clarificationOnly ? undefined : requested);
        const version = this.record.number;
        const storageId = comparisonId(repository, target, source);
        this.exporting = true;
        this.notify();
        try {
            if (sourceCommit !== await git.resolve(repository, source)) throw new Error("来源分支已前进，请先刷新比较。");
            const latest = await versions.currentRange(repository, target, source, this.data);
            if (latest.head !== head || latest.base !== base || latest.sourceCommit !== sourceCommit
                || latest.targetCommit !== targetCommit) {
                throw new Error("分支或工作树内容已变化，请先刷新比较。");
            }
            if (actions.edit) await changes.assertHead(repository, source, sourceCommit);
            const pushDestination = actions.push ? await changes.pushDestination(repository, source) : null;
            const pendingOpinions = clarificationOnly ? [] : this.record.opinions.filter(note =>
                (this.snapshot.original.files.some(file => file.id === note.fileId && file.digest === note.digest) || note.invalid)
                && this.needsReply(note, actions.edit));
            const opinions = pendingOpinions.map(note => {
                const { id, revision, path, side, start, end, text, excerpt, invalid, anchorBlob } = note;
                const file = this.snapshot.original.files.find(item => item.id === note.fileId);
                return { id, revision, path, sidePath: side === "old" ? file?.oldPath || path : path,
                    side, start, end, text, excerpt, invalid, anchorBlob, previousReply: comments.lastAgentReply(note)?.text };
            });
            const sourceFiles = this.snapshot.original.files;
            const clarificationFiles = clarificationOnly
                ? uncoveredFiles(sourceFiles, this.record.clarifications)
                : sourceFiles
                    .filter(file => file.status !== "U" && this.record.clarifications[file.id]?.digest !== file.digest)
                    .map(({ path, oldPath, status, digest }) => ({ path, oldPath, status, digest }));
            const summaryFiles = pendingSummaries(sourceFiles, this.record.summaries);
            if (clarificationOnly && !clarificationFiles.length && !summaryFiles.length) {
                void vscode.window.showInformationMessage("当前版本的变更摘要和行澄清已齐全。");
                return;
            }
            if (!opinions.length && !clarificationFiles.length && !summaryFiles.length) {
                throw new Error("没有待回复的意见、摘要或澄清。");
            }
            const directory = await this.requestDirectory(input);
            const job = await handoff.writeRequest(directory, {
                purpose, version, repository, target, source, targetCommit, base, sourceHead: sourceCommit,
                sourceTree: head, actions, pushDestination, opinions, clarificationFiles, summaryFiles,
            });
            await this.exports.add({ ...job, storeKey: this.storeKey, storageId });
            if (!clarificationOnly) await this.updateRecord((_, data) => { data.automation = actions; });
            await this.context.workspaceState.update(directoryKey, directory);
            this.exportDirectory = directory;
            const exported = clarificationOnly
                ? new Set([...clarificationFiles, ...summaryFiles].map(file => file.path)).size + " 个文件待说明"
                : opinions.length + " 条意见";
            this.status = { kind: "success", text: "已导出 " + version + " · " + exported };
            void this.showExportActions(job.filename);
            return job;
        } finally {
            this.exporting = false;
            this.notify();
        }
    }

    async showExportActions(filename) {
        const choice = await vscode.window.showInformationMessage(
            "需求已导出，请把 Markdown 文档交给你的 Agent。", "打开文件夹", "复制文件目录",
        );
        if (choice === "打开文件夹") {
            await this.guard(() => vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(filename)));
        }
        if (choice === "复制文件目录") {
            await this.guard(() => vscode.env.clipboard.writeText(path.dirname(filename)));
        }
    }

    async receiveResult(job, result) {
        if (this.busy) return false;
        this.receiving = true;
        try {
            const { request, storeKey } = job;
            const { repository, source, target } = request;
            const clarificationOnly = request.purpose === "clarifications";
            const storage = await this.storage(repository);
            const reviewKey = comparisonKey(repository, target, source);
            const state = await storage.change(reviewKey, async stored => {
                const data = importLegacy(stored, this.legacy(repository, target, source, storeKey));
                if (data.receipts?.[request.requestId]) return { data };
                const matches = version => version.range.base === request.base
                    && (version.range.headTree || version.range.head) === request.sourceTree;
                const sameCommits = version => version.range.base === request.base
                    && version.range.targetCommit === request.targetCommit && version.range.sourceCommit === request.sourceHead;
                const versionsForRequest = versions.reviewVersions(data);
                const initial = versionsForRequest.find(item => item.number === request.version && (sameCommits(item) || matches(item)))
                    || versionsForRequest.find(item => sameCommits(item) && matches(item))
                    || versionsForRequest.find(matches)
                    || data.versions?.find(item => item.range.sourceCommit === request.sourceHead);
                if (!initial) throw new Error("找不到导出时的评阅版本。");
                const head = await git.resolve(repository, source);
                if (head !== result.sourceHead) throw new Error("来源分支当前提交与 Agent 回传不一致。");
                if (result.commit) {
                    const parent = (await git.git(repository, ["rev-parse", head + "^"])).trim();
                    if (parent !== request.sourceHead) throw new Error("Agent 回传的提交须直接基于导出时的来源提交。");
                    const touched = (await git.git(repository, ["diff", "--no-renames", "--name-only", "-z", parent, head, "--"]))
                        .split("\0").filter(Boolean);
                    const reported = new Set(result.changedPaths);
                    if (touched.some(name => !reported.has(name))) throw new Error("Agent 回传的路径遗漏了本轮提交的文件。");
                }
                if (request.actions.edit && head === request.sourceHead && result.changedPaths.length) {
                    await changes.assertHead(repository, source, head);
                    data.workingPaths = [...new Set([...(data.workingPaths || []), ...result.changedPaths])];
                }

                const replies = new Map(result.replies.map(reply => [reply.id, reply]));
                const at = new Date().toISOString();
                for (const revision of versionsForRequest) {
                    for (const note of revision.opinions) {
                        const reply = replies.get(note.id);
                        if (reply?.revision !== note.revision) continue;
                        note.replies.push({ author: "agent", requestId: request.requestId, revision: note.revision, text: reply.text, at });
                        if (request.actions.edit && reply.handled) note.editRevision = note.revision;
                    }
                }
                const { version, snapshot } = await versions.refresh(repository, target, source, data);
                if (clarificationOnly && (result.status !== "blocked" || result.clarifications.length)
                    && (snapshot.base !== request.base || snapshot.head !== request.sourceTree
                        || snapshot.sourceCommit !== request.sourceHead)) {
                    throw new Error("导出时的快照已变化。请刷新比较并重新导出修改澄清需求。");
                }
                const clarifications = new Map();
                const filesByPath = new Map(snapshot.files.map(file => [file.path, file]));
                const cachedBlobs = new Map();
                const blobFor = (file, side) => {
                    const name = side === "old" ? file.oldPath || file.path : file.path;
                    const object = side === "old" ? snapshot.base : snapshot.head;
                    const key = object + "\0" + name;
                    if (!cachedBlobs.has(key)) cachedBlobs.set(key, versions.blobId(repository, object, name));
                    return cachedBlobs.get(key);
                };
                const cachedLengths = new Map();
                for (const point of result.clarifications) {
                    if (point.side !== "new") throw new Error("修改澄清需要定位到新版。");
                    const file = filesByPath.get(point.path);
                    if (!file) continue;
                    const blob = await blobFor(file, point.side);
                    if ((blob || "") !== point.blob) continue;
                    if (point.start === 0) {
                        if (point.end !== 0 || await git.blob(snapshot, file, "new")) continue;
                    }
                    if (!cachedLengths.has(blob)) {
                        cachedLengths.set(blob, (await git.blob(snapshot, file, point.side)).split("\n").length);
                    }
                    if (point.end > cachedLengths.get(blob)) continue;
                    if (!clarifications.has(file.id)) clarifications.set(file.id, { digest: file.digest, points: [] });
                    const { side, start, end, text } = point;
                    clarifications.get(file.id).points.push({ side, start, end, text });
                }
                for (const [fileId, value] of clarifications) {
                    const previous = version.clarifications[fileId];
                    if (clarificationOnly && previous?.digest === value.digest) {
                        value.points = mergePoints(previous.points, value.points);
                    }
                    version.clarifications[fileId] = value;
                }
                for (const item of result.fileSummaries || []) {
                    const file = filesByPath.get(item.path);
                    if (!file) continue;
                    const sentences = summarySentences(item.sentences, summaryLimit(file));
                    if (!sentences.length) continue;
                    const [oldBlob, newBlob] = await Promise.all([blobFor(file, "old"), blobFor(file, "new")]);
                    if ((oldBlob || "") !== item.oldBlob || (newBlob || "") !== item.newBlob) continue;
                    (version.summaries ||= {})[file.id] = { digest: file.digest, sentences };
                }
                if (clarificationOnly && result.status === "completed") {
                    const missing = uncoveredFiles(snapshot.files, version.clarifications);
                    if (missing.length) {
                        const [{ start, end }] = missing[0].ranges;
                        const line = start === 0 ? "文件级说明" : start === end ? "L" + start : "L" + start + "–" + end;
                        throw new Error("还有 " + missing.length + " 个文件的变更行缺少澄清。"
                            + missing[0].path + " 新版 " + line
                            + "。补齐后重新保存回传文件。");
                    }
                    const missingSummary = request.summaryFiles?.find(item => {
                        const file = filesByPath.get(item.path);
                        return file && version.summaries?.[file.id]?.digest !== file.digest;
                    });
                    if (missingSummary) {
                        throw new Error("缺少 " + missingSummary.path + " 的变更摘要。补齐后重新保存回传文件。");
                    }
                }
                const fixed = await versions.syncFixed(repository, target, source, data);
                (data.receipts ||= {})[request.requestId] = {
                    version: fixed?.number || version.number, status: result.status, summary: result.summary, at,
                };
                return { data, result: version };
            });
            const version = state.result;
            if (!version) return true;
            const active = this.activeStorage === storage && this.reviewKey === reviewKey;
            const success = result.status === "completed";
            const task = clarificationOnly ? "修改澄清" : "评阅";
            const message = task + (success ? "完成 · " : result.status === "partial" ? "部分完成 · " : "受阻 · ")
                + version.number + " · " + result.summary.slice(0, 160);
            if (active) {
                await this.adoptShared(state);
                this.status = { kind: success ? "success" : "error", text: message };
            }
            const toast = success ? vscode.window.showInformationMessage : vscode.window.showWarningMessage;
            void toast(message, "查看版本").then(choice => {
                if (choice) void this.guard(async () => {
                    if (!this.scanning.includes(repository)) await this.discover();
                    await this.select(repository, target, source);
                    await this.selectVersion(version.number);
                    if (this.currentFile) await this.openFile(this.currentFile.id);
                    await vscode.commands.executeCommand(id + ".controls.focus", { preserveFocus: true });
                });
            });
            return true;
        } finally {
            this.receiving = false;
            this.notify();
        }
    }

    async importClarifications() {
        if (!this.snapshot || this.busy) throw new Error("请先生成分支比较。");
        const snapshot = this.snapshot;
        const picked = await vscode.window.showOpenDialog({ canSelectMany: false, filters: { JSON: ["json"] }, title: "选择 HTML 的 clarifications.json" });
        if (!picked?.length) return;
        const raw = await vscode.workspace.fs.readFile(picked[0]);
        const data = JSON.parse(Buffer.from(raw).toString("utf8"));
        if (this.busy || snapshot !== this.snapshot || data.base !== snapshot.base
            || data.head !== snapshot.head && (snapshot.working || data.head !== snapshot.sourceCommit)) {
            throw new Error("澄清文件的合并基点和源提交必须与当前比较一致。");
        }
        await this.updateRecord(record => {
            for (const file of snapshot.original.files) {
                const points = data.files?.[file.path];
                if (!Array.isArray(points)) continue;
                record.clarifications[file.id] = {
                    digest: file.digest,
                    points: points.flatMap(point => {
                        if (point.side !== "new" || typeof point.reason !== "string" || !Array.isArray(point.ranges)) return [];
                        const ranges = point.ranges.length ? point.ranges : [{ start: 0, end: 0 }];
                        return ranges.filter(range => Number.isSafeInteger(range.start) && Number.isSafeInteger(range.end)
                            && range.start >= 0 && range.end >= range.start).map(range => ({ ...range, side: point.side, text: point.reason }));
                    }),
                };
            }
        });
    }

    async message(message, panel) {
        if (!message || typeof message !== "object") return;
        if (message.type === "ready") {
            this.notify();
            if (panel === "controls" && !this.scanning.length && !this.loading) await this.discover();
            if (panel === "controls" && this.controls?.visible) await this.showAllOpinions();
        } else if (panel === "controls") {
            if (message.type === "discover") await this.discover();
            if (message.type === "select") await this.select(message.repository, message.target, message.source,
                { targetExplicit: message.targetExplicit === true ? true : undefined });
            if (message.type === "mode") await this.setMode(message.mode);
            if (message.type === "version") await this.selectVersion(message.version);
            if (message.type === "refresh") await this.refreshDiff();
            if (message.type === "updateUpstream") await this.updateUpstream();
            if (message.type === "automation" && this.isOngoing && !this.busy) {
                await this.updateRecord((_, data) => { data.automation = changes.automation(message.automation); }, true);
            }
            if (message.type === "browseDirectory") await this.browseDirectory(message.directory);
            if (message.type === "export") await this.exportRequest(message.directory, message.automation);
            if (message.type === "exportClarifications") await this.exportRequest(message.directory, undefined, "clarifications");
        } else {
            if (message.type === "openSource" && message.comparison === this.snapshot?.token) {
                await this.openSource(message.fileId);
            }
            if (message.type === "reveal" && message.comparison === this.snapshot?.token) {
                await this.reveal(message.fileId, message.side, message.start, message.end);
            }
            if (message.type === "deleteOpinion" && message.comparison === this.snapshot?.token) {
                await this.deleteOpinion(message.opinionId, message.revision);
                this.detail?.webview.postMessage({ type: "deleted", opinionId: message.opinionId });
            }
            if (message.type === "opinion") {
                try {
                    if (message.comparison !== this.snapshot?.token) throw new Error("比较已切换，请重新选择行范围。");
                    await this.addOpinion(message.selection, message.text, message.editingId);
                    this.detail?.webview.postMessage({ type: "submitted" });
                } catch (error) {
                    this.detail?.webview.postMessage({ type: "submissionError" });
                    throw error;
                }
            }
        }
    }

    async bind(view, panel) {
        this[panel] = view;
        const uri = this.context.extensionUri;
        view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(uri, "media")] };
        view.webview.onDidReceiveMessage(message => this.guard(() => this.message(message, panel)));
        const onVisibility = panel === "detail" ? view.onDidChangeViewState : view.onDidChangeVisibility;
        onVisibility(() => {
            if (!view.visible) return;
            this.notify();
            if (panel === "controls") void this.guard(() => this.showAllOpinions());
        });
        view.onDidDispose(() => { if (this[panel] === view) this[panel] = undefined; });
        const file = name => view.webview.asWebviewUri(vscode.Uri.joinPath(uri, "media", name)).toString();
        const template = await fs.readFile(vscode.Uri.joinPath(uri, "media", panel + ".html").fsPath, "utf8");
        view.webview.html = template.replaceAll("{{csp}}", view.webview.cspSource).replace("{{style}}", file("review.css"))
            .replace("{{script}}", file(panel + ".js"));
    }

    async guard(action) {
        try { return await action(); }
        catch (error) { vscode.window.showErrorMessage("分支评阅：" + error.message); }
    }

    dispose() {
        clearTimeout(this.documentTimer);
        clearInterval(this.sharedTimer);
        this.exports.dispose();
        for (const storage of this.storages.values()) storage.dispose();
        this.files.dispose();
        this.allOpinions.dispose();
    }
}

function activate(context) {
    const review = new Review(context);
    const register = (command, handler) => vscode.commands.registerCommand(id + "." + command,
        (...args) => review.guard(() => handler(...args)));
    review.fileTree = vscode.window.createTreeView(id + ".files", { treeDataProvider: review.files });
    review.opinionsView = vscode.window.createTreeView(opinionsViewId,
        { treeDataProvider: review.allOpinions, showCollapseAll: true });
    review.updateAllOpinions();
    void vscode.commands.executeCommand("setContext", flatContext, review.files.flat);
    context.subscriptions.push(
        review,
        review.fileTree,
        review.opinionsView,
        vscode.window.registerWebviewViewProvider(id + ".controls", { resolveWebviewView: view => review.bind(view, "controls") }),
        vscode.workspace.registerTextDocumentContentProvider(scheme, { provideTextDocumentContent: uri => review.document(uri) }),
        vscode.window.onDidChangeTextEditorSelection(event => review.selectEditor(event.textEditor, event.selections[0])),
        vscode.window.onDidChangeActiveTextEditor(editor => review.selectEditor(editor)),
        vscode.workspace.onDidChangeTextDocument(event => review.documentChanged(event.document)),
        vscode.workspace.onDidSaveTextDocument(document => { void review.guard(() => review.sourceSaved(document)); }),
        review.fileTree.onDidExpandElement(event => review.files.setExpanded(event.element, true)),
        review.fileTree.onDidCollapseElement(event => review.files.setExpanded(event.element, false)),
        vscode.workspace.onDidChangeWorkspaceFolders(() => review.guard(() => review.discover())),
        register("open", async () => {
            await vscode.commands.executeCommand(id + ".controls.focus", { preserveFocus: true });
            await review.focusDetail();
            await review.showAllOpinions();
        }),
        register("showAllOpinions", () => review.showAllOpinions(false)),
        register("expandAllOpinions", () => review.expandAllOpinions()),
        register("revealOpinion", (reviewKey, number, opinionId) => review.revealOpinion(reviewKey, number, opinionId)),
        register("deleteOpinion", node => review.deleteOpinion(node.opinionId, node.revision, node.versionNumber, node.reviewKey)),
        register("refresh", () => review.refreshDiff()),
        register("openFile", fileId => review.openTreeFile(fileId)),
        register("openWorkingFile", node => review.openWorkingFile(node)),
        register("expandFolders", () => review.files.expandAll(true)),
        register("collapseFolders", () => review.files.expandAll(false)),
        register("showFlatFiles", () => review.setFileLayout(true)),
        register("showFileTree", () => review.setFileLayout(false)),
        ...["Name", "Absolute", "Relative"].flatMap(format => [
            register("copyFile" + format, target => review.copyPath(target, format.toLowerCase())),
            register("copyFolder" + format, target => review.copyPath(target, format.toLowerCase())),
        ]),
        register("importClarifications", () => review.importClarifications()),
    );
    return review;
}

module.exports = { activate };
