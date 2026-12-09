"use strict";

function isAgentReply(reply) { return reply.author !== "user"; }

function lastAgentReply(opinion) { return (opinion.replies || []).findLast(isAgentReply); }

function allVersions(data) {
    return [...(data?.versions || []), ...(data?.ongoing ? [data.ongoing] : [])];
}

function copiesOf(data, id) {
    return allVersions(data).flatMap(version => (version.opinions || []).filter(note => note.id === id));
}

function canDeleteOpinion(data, id) {
    const copies = copiesOf(data, id);
    return copies.length > 0 && copies.every(note => !(note.replies || []).some(isAgentReply));
}

function pruneDeletedOpinions(data) {
    for (const version of allVersions(data)) {
        if (!version.opinions) continue;
        const removedPaths = new Set(version.opinions.filter(note => data.deletedOpinions?.[note.id]).map(note => note.path));
        version.opinions = version.opinions.filter(note => !data.deletedOpinions?.[note.id]);
        if (removedPaths.size && version.extraFiles) {
            version.extraFiles = version.extraFiles.filter(name => !removedPaths.has(name)
                || version.opinions.some(note => note.path === name));
        }
    }
    return data;
}

function deleteOpinion(data, id) {
    if (!copiesOf(data, id).length) throw new Error("找不到要删除的评阅意见。");
    if (!canDeleteOpinion(data, id)) throw new Error("已有 Agent 回复的评阅意见不能删除。");
    (data.deletedOpinions ||= {})[id] = true;
    pruneDeletedOpinions(data);
}

module.exports = { isAgentReply, lastAgentReply, canDeleteOpinion, pruneDeletedOpinions, deleteOpinion };
