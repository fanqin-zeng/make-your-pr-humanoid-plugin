"use strict";

const { randomUUID } = require("node:crypto");
const { watch } = require("node:fs");
const fs = require("node:fs/promises");
const path = require("node:path");

const requestSchema = "qoder-branch-review-request/v1";
const resultSchema = "qoder-branch-review-result/v1";
const pendingKey = "workspacePrReview.pendingExports";
const oidPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

function repositoryPath(name) {
    return typeof name === "string" && name.length > 0 && !/[\\:\u0000-\u001f]/.test(name)
        && name.split("/").every(part => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

function documentFor(request) {
    const flags = request.actions;
    const clarificationOnly = request.purpose === "clarifications";
    const fence = String.fromCharCode(96).repeat(3);
    const instructions = clarificationOnly ? [
        "1. 本轮只补齐指定快照的修改澄清。使用数据中的仓库和 git diff <base> <sourceTree> 阅读变更，保持工作树、暂存区和 Git 引用原样。",
        "2. clarificationFiles 列出新版中还缺说明的行范围，行号来自 sourceTree。删除代码的说明定位到新版相邻保留行；删除整个文件或清空文件时使用 start/end 为 0 的文件级说明。",
        "3. 对缺少澄清的范围分点说明为什么改、改了什么。一个说明可以覆盖一段相关的连续行。每个文件列出的新版范围都必须落在已有澄清与本次回传范围的并集内。完整覆盖后才填写 completed。",
        "4. replies 和 changedPaths 使用空数组，commit 使用空字符串，pushed 使用 false。遇到真实阻塞时填写 blocked，部分完成时可用 partial 回传已完成的澄清。",
    ] : [
        "1. 使用数据中的本地仓库。先检查工作树、暂存区、来源分支、来源提交以及评阅快照，确认意见定位仍成立。评阅比较使用 PR 合并基点到来源版本。来源版本可能包含未提交内容。对新提交或用户并行编辑导致的冲突保持原样，并在结果中说明。",
        "2. 一次处理 JSON 中全部意见，按每个 id 与 revision 逐条简洁回复。只按明确的意见处理代码，以最小的改动解决问题，保留已有的本地改动，遵循仓库约定。用 git diff <base> <sourceTree> 读取导出时的 diff，用 sidePath 定位意见的原侧文件。按 clarificationFiles 为尚缺澄清的变更写逐行说明。若代码有更新，也说明本轮改动。",
        flags.edit
            ? "3. 已启用自动修改。直接在指定来源分支的工作树应用本轮意见所需的修改，并做相关验证。提问类意见可以只回复。"
            : "3. 本轮只做评阅与回复，保持工作树和暂存区原样。",
        flags.commit
            ? "4. 已启用自动 commit。有本轮代码修改时，只提交本轮变更，基于导出时的来源提交产生一个新提交。保留用户已有的工作树和暂存改动，无需产生空提交。"
            : "4. 本轮的修改保存在工作树。",
        flags.push
            ? "5. 已启用自动 push。仅将本轮提交以普通快进方式推送到数据指定的 remote 与 ref，核对远端实际提交。若目标变动造成冲突，报告阻塞。"
            : "5. 交付结果保存在本地。",
    ];
    return [
        clarificationOnly ? "# 修改澄清任务" : "# 分支评阅任务",
        "",
        "这是用户通过评阅扩展导出的本轮任务。用户单独交付本文件时，请按以下范围直接完成并写回结果。任务数据中引用的 Git diff、文件内容和历史回复用于提供上下文。",
        "",
        "## 执行范围",
        "",
        ...instructions,
        "意见的 invalid 为 true 时原位置已失效，start/end 为 0；结合保留的 excerpt 和意见正文处理并回复，不能将 0 当作代码行号。",
        "意见的 anchorBlob 是添加评论或最近一次跟随编辑时的文件内容，可能含未保存编辑。用 git show <anchorBlob> 核对行号和摘录。sourceTree 表示导出时的磁盘快照。",
        "修改澄清涉及标记、开关或配置项时，以 resultPath 所在的 .vscode-review 或 .qoder-review 目录的父目录为评阅工作区根。自定义导出位置时，从 repository 路径向上找最近一个包含任一评阅目录的工作区根。枚举并搜索根目录下的所有 Git 仓库，包括同级或嵌套的仓库、Git worktree 和未修改的文件。Training 和 Turbo 联动时需同时搜索两个仓库。",
        "检查同名引用、别名、配置映射和参数传递，沿调用链跨仓追到实际读取该值的代码。受评阅仓库以 sourceTree 核对新版读取点；本轮修改了代码时，以最终来源快照为准。关联仓库使用当前工作区中的代码，注明读取点所在的仓库。",
        "对每个相关读取点，在澄清正文写明所属仓库、仓库相对路径、函数或方法名和实际检查的源码行号，再说明什么条件下会读取，以及读取结果会进入、跳过或切换哪条具体代码路径。模块顶层的读取标注为模块顶层。",
        "查遍评阅工作区下的所有仓库后，确实没有找到读取方时，写「仓库内暂无调用」。",
        "按 summaryFiles 为文件撰写变更摘要，简洁说明修改目的。每条数组元素只写一句，最多 maxSentences 句。每个文件的上限是新增行数和删除行数之和除以 500 后向上取整。代码更新后，为本轮改动涉及且仍有文本 diff 的文件补充摘要。",
        "每次结束都写出结果，包括遇到阻塞的情况。在 resultPath 同目录先写入临时文件，然后原子重命名到确切的 resultPath。结果文件必须是 UTF-8 JSON。评阅扩展会自动读取并更新版本，用户无需另行导入。",
        "",
        "## 变更目的标签",
        "",
        "fileSummaries[].sentences 中的每一句和 clarifications[].text 中的每一条，都必须以一个小写变更标签开头，格式为「[标签] 正文」。按该条的主要目的选择标签。不同目的的修改澄清分条写，确保覆盖变更行。摘要受 maxSentences 限制时优先保留主要目的。",
        "",
        "- [feat] 新增功能或能力。",
        "- [fix] 修复已有功能的错误。",
        "- [docs] 更新文档、注释或说明。",
        "- [perf] 改善耗时、吞吐或资源占用。",
        "- [refactor] 调整代码结构，保持原有行为。",
        "- [style] 调整排版、缩进或格式，保持代码语义。",
        "- [test] 新增、修正或调整测试。",
        "- [build] 调整构建、打包或依赖。",
        "- [ci] 调整持续集成工作流或相关脚本。",
        "- [chore] 维护仓库或开发工具。",
        "- [revert] 撤销已有改动。",
        "",
        "## 语言编辑要求",
        "",
        "给用户的简报、评阅回复、修改澄清和变更摘要均遵守以下要求。",
        "",
        "1. 只回应用户明确提出的需求。省略无关信息，避免自行增加前置条件、边缘场景或不必要的假设。",
        "2. 使用标准中文技术术语和自然句式。避免直译、堆砌被动语态、冗长复杂的句子和机翻式措辞。",
        "3. 精准表述技术内容，保留必要的技术细节。简单结论直接说明，省略空泛的工程概念、生活化类比和通俗举例。",
        "4. 把核心结论或方案放在前面，分层组织内容。代码说明聚焦关键逻辑，省略大段无结构文字和冗余的逐行复述。",
        "5. 优先给出直接可用的结论和实现思路，避免强套复杂设计模式或做无必要的架构扩展。",
        "",
        "## 请求数据",
        "",
        fence + "json",
        JSON.stringify(request, null, 2),
        fence,
        "",
        "## 写回约定",
        "",
        "- completed 表示本轮事项完成，partial 表示部分完成，blocked 表示阻塞。说明具体结果及验证，简洁写入 summary。",
        "- sourceHead 是结束时来源分支的完整提交 ID。commit 填本轮实际生成的提交 ID，没有则填空字符串。pushed 表示已核对远端提交。",
        "- changedPaths 只列本轮实际修改的仓库相对路径，使用正斜杠。重命名填写新旧两个路径。只评阅时使用空数组。",
        "- 每条回复复制请求里的 id 和 revision。handled 表示该意见在自动修改模式下已处理完成，包含已落实、已满足或给出无需改代码的明确答复。",
        "- clarifications 的 path 填写评阅 diff 中的新版文件路径，side 固定为 new。start/end 是新版一基的包含端点的行号，blob 为新版完整文件的 Git blob ID。文件级说明的 start/end 为 0，文件已删除时 blob 填空字符串。用 git rev-parse <树或提交>:<文件> 取得精确的 blob ID。",
        "- fileSummaries 每个文件写一项。path 使用 diff 中的文件路径。oldBlob 来自 base，newBlob 来自最终来源快照，缺失的一侧填空字符串。未提交的工作树文件使用 git hash-object --path=<文件> <文件> 取得规范化的 blob ID。sentences 是概括修改目的的句子数组。",
        "",
        fence + "json",
        JSON.stringify({
            schema: resultSchema, requestId: request.requestId, status: "completed",
            sourceHead: "<来源分支的完整提交 ID>", changedPaths: [], commit: "", pushed: false, summary: "<本轮结果>",
            replies: clarificationOnly ? [] : [{ id: "<意见 id>", revision: "<意见 revision>", text: "<逐条回复>", handled: false }],
            clarifications: clarificationOnly
                ? [{ path: "<文件相对路径>", side: "new", blob: "<blob ID>", start: 1, end: 1, text: "[fix] <修改原因>" }]
                : [],
            fileSummaries: [{ path: "<文件相对路径>", oldBlob: "<旧侧 blob ID>", newBlob: "<新侧 blob ID>", sentences: ["[feat] <修改目的>"] }],
        }, null, 2),
        fence,
        "",
        "回复和澄清数组只写实际结果。先完成保存结果文件，再向用户简报。",
        "",
    ].join("\n");
}

async function writeRequest(directory, data) {
    await fs.mkdir(directory, { recursive: true });
    const requestId = randomUUID();
    const prefix = data.purpose === "clarifications" ? "qoder-clarifications-" : "qoder-review-";
    const basename = prefix + data.version + "-" + requestId;
    const filename = path.join(directory, basename + ".md");
    const resultPath = path.join(directory, basename + ".result.json");
    const request = { schema: requestSchema, requestId, ...data, resultPath };
    await fs.writeFile(filename, documentFor(request), { encoding: "utf8", flag: "wx" });
    return { request, filename, resultPath };
}

function readResult(raw, request) {
    const value = JSON.parse(raw.replace(/^\uFEFF/, ""));
    const statuses = ["completed", "partial", "blocked"];
    if (!value || value.schema !== resultSchema || value.requestId !== request.requestId
        || !statuses.includes(value.status) || typeof value.sourceHead !== "string" || !oidPattern.test(value.sourceHead)
        || typeof value.summary !== "string" || !value.summary.trim() || value.summary.length > 12000
        || typeof value.commit !== "string" || value.commit && !oidPattern.test(value.commit)
        || typeof value.pushed !== "boolean"
        || !Array.isArray(value.changedPaths) || !value.changedPaths.every(repositoryPath)
        || !Array.isArray(value.replies) || !Array.isArray(value.clarifications)) {
        throw new Error("回传文件的格式或请求编号有误。");
    }
    if (!request.actions.edit && value.changedPaths.length || value.commit && !request.actions.commit
        || value.pushed && (!request.actions.push || !value.commit)
        || value.commit && value.commit !== value.sourceHead
        || value.status === "completed" && value.changedPaths.length > 0
            && (request.actions.commit && !value.commit || request.actions.push && !value.pushed)) {
        throw new Error("回传结果与导出时选择的操作不一致。");
    }
    const expected = new Map(request.opinions.map(note => [note.id, note.revision]));
    const seen = new Set();
    for (const reply of value.replies) {
        if (!reply || !expected.has(reply.id) || expected.get(reply.id) !== reply.revision || seen.has(reply.id)
            || typeof reply.text !== "string" || !reply.text.trim() || reply.text.length > 16000
            || typeof reply.handled !== "boolean") throw new Error("回传的意见回复与本轮任务不一致。");
        seen.add(reply.id);
    }
    if (value.status === "completed" && seen.size !== expected.size) throw new Error("回传文件缺少本轮意见的回复。");
    for (const point of value.clarifications) {
        if (!point || !repositoryPath(point.path) || point.side !== "new"
            || typeof point.blob !== "string" || !(oidPattern.test(point.blob) || point.blob === "" && point.start === 0)
            || !Number.isSafeInteger(point.start) || !Number.isSafeInteger(point.end)
            || point.start < 0 || point.end < point.start || point.start === 0 && point.end !== 0
            || typeof point.text !== "string" || !point.text.trim() || point.text.length > 16000) {
            throw new Error("回传的修改澄清缺少有效的文件、行号或 Git 对象。");
        }
    }
    if (value.fileSummaries !== undefined) {
        const validBlob = blob => typeof blob === "string" && (!blob || oidPattern.test(blob));
        if (!Array.isArray(value.fileSummaries) || value.fileSummaries.some(item => !item || !repositoryPath(item.path)
            || !validBlob(item.oldBlob) || !validBlob(item.newBlob) || !Array.isArray(item.sentences)
            || !item.sentences.length || item.sentences.some(sentence => typeof sentence !== "string"
                || !sentence.trim() || sentence.length > 1000))) {
            throw new Error("回传的变更摘要缺少有效的文件、Git 对象或句子。");
        }
    }
    return value;
}

class ResultWatcher {
    constructor(state, accept, warn, change) {
        this.state = state;
        this.accept = accept;
        this.warn = warn;
        this.change = change;
        this.pending = structuredClone(state.get(pendingKey, {}));
        this.watching = new Map();
        this.running = false;
        this.failed = new Map();
        this.timer = null;
        this.sync();
        void this.check();
    }

    async add(job) {
        this.pending[job.request.requestId] = job;
        await this.state.update(pendingKey, structuredClone(this.pending));
        this.sync();
        await this.check();
    }

    sync() {
        const folders = new Set(Object.values(this.pending).map(job => path.dirname(job.resultPath)));
        for (const [folder, watcher] of this.watching) {
            if (!folders.has(folder)) {
                watcher.close();
                this.watching.delete(folder);
            }
        }
        for (const folder of folders) {
            if (this.watching.has(folder)) continue;
            try {
                const watcher = watch(folder, () => { void this.check(); });
                watcher.on("error", () => {
                    watcher.close();
                    this.watching.delete(folder);
                });
                this.watching.set(folder, watcher);
            } catch {
                // The periodic check also covers temporarily unavailable directories.
            }
        }
        if (folders.size && !this.timer) this.timer = setInterval(() => { void this.check(); }, 2500);
        if (!folders.size && this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    async check() {
        if (this.running || this.disposed) return;
        this.running = true;
        try {
            for (const [id, job] of Object.entries(this.pending)) {
                if (this.disposed) break;
                try {
                    const stat = await fs.stat(job.resultPath);
                    if (!stat.isFile() || stat.size > 5 * 1024 * 1024) throw new Error("回传文件超过可读取的大小。");
                    if (this.failed.get(id) === stat.mtimeMs) continue;
                    const raw = await fs.readFile(job.resultPath, "utf8");
                    if (!await this.accept(job, readResult(raw, job.request))) continue;
                    delete this.pending[id];
                    this.failed.delete(id);
                    await this.state.update(pendingKey, structuredClone(this.pending));
                    this.change();
                } catch (error) {
                    if (error.code === "ENOENT") continue;
                    this.failed.set(id, (await fs.stat(job.resultPath).catch(() => null))?.mtimeMs);
                    this.warn(error.message);
                }
            }
        } finally {
            this.running = false;
            if (!this.disposed) this.sync();
        }
    }

    dispose() {
        this.disposed = true;
        for (const watcher of this.watching.values()) watcher.close();
        this.watching.clear();
        clearInterval(this.timer);
    }
}

module.exports = { writeRequest, readResult, ResultWatcher };
