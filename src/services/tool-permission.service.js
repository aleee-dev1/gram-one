// Per-tool, per-scope auto-execution permissions.
//
// A permission answers one question: "may this tool run without the user
// clicking Allow?" Levels mirror the four dropdown options:
//   confirm → no grant row (default)
//   chat    → grant tied to one conversation (real id or temp new-chat key)
//   project → grant tied to one project
//   global  → grant for every project
//
// Resolution is unambiguous because a tool has at most ONE grant row.

import crypto from "node:crypto";
import { getConversation } from "../db/conversations.repo.js";
import { getProject } from "../db/projects.repo.js";
import { getToolByFullName } from "../db/mcp.repo.js";
import {
    listToolPermissions,
    setToolPermission,
    clearToolPermission,
    migrateTempPermissions,
    pruneTempPermissions
} from "../db/tool-permissions.repo.js";
import { log } from "../logger.js";

export const PERMISSION_LEVELS = ["confirm", "chat", "project", "global"];

const TEMP_KEY_RE = /^tmp_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TEMP_TTL_MS = 24 * 60 * 60 * 1000;
let lastPrune = 0;

export class PermissionError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.name = "PermissionError";
        this.status = status;
    }
}

export function isTempChatKey(key) {
    return typeof key === "string" && TEMP_KEY_RE.test(key);
}

function maybePrune() {
    const now = Date.now();
    if (now - lastPrune < 60_000) return;
    lastPrune = now;
    pruneTempPermissions(TEMP_TTL_MS).catch(err =>
        log.warn("perms", `temp permission prune failed: ${err.message}`));
}

/** Resolve the chat/project context a permission read or write applies to. */
export async function resolveContext({ conversation_id, project_id, chat_scope_key } = {}) {
    maybePrune();
    const raw = chat_scope_key ?? conversation_id;
    const key = raw == null ? null : String(raw);

    let conversation = null;
    let chatKey = null;
    if (key && isTempChatKey(key)) {
        chatKey = key;
    } else if (key && /^\d+$/.test(key)) {
        conversation = await getConversation(key);
        if (conversation) chatKey = key;
    }

    let projectId = project_id == null ? null : Number(project_id);
    if (conversation?.project_id) projectId = conversation.project_id;
    if (!Number.isInteger(projectId) || projectId <= 0) projectId = null;

    return { chatKey, projectId, conversation };
}

/** Context used when the server executes a tool for a real conversation. */
export async function contextForConversation(convId) {
    const conversation = await getConversation(convId);
    return {
        chatKey: conversation ? String(convId) : null,
        projectId: conversation?.project_id ?? null,
        conversation
    };
}

function levelForRow(row, { chatKey, projectId }) {
    if (row.scope === "global") return "global";
    if (row.scope === "project" && projectId && row.scope_key === String(projectId)) return "project";
    if (row.scope === "chat" && chatKey && row.scope_key === chatKey) return "chat";
    return null;
}

/** Effective level per tool for a context (unlisted tools default to "confirm"). */
export async function getEffectiveLevels(context) {
    const rows = await listToolPermissions();
    const levels = {};
    for (const row of rows) {
        const level = levelForRow(row, context);
        if (level) levels[row.tool_name] = level;
    }
    return levels;
}

/** Names of tools that may auto-execute in this context. */
export async function getAutoAllowedToolNames(context) {
    const rows = await listToolPermissions();
    const allowed = new Set();
    for (const row of rows) {
        if (levelForRow(row, context)) allowed.add(row.tool_name);
    }
    return allowed;
}

export async function setPermission({ tool_name, level, conversation_id, project_id, chat_scope_key }) {
    if (!PERMISSION_LEVELS.includes(level)) {
        throw new PermissionError(`Invalid permission level: ${level}`);
    }
    const tool = await getToolByFullName(tool_name);
    if (!tool) throw new PermissionError("Unknown tool.", 404);

    const context = await resolveContext({ conversation_id, project_id, chat_scope_key });

    if (level === "confirm") {
        await clearToolPermission(tool_name);
        return { ok: true, level };
    }

    if (level === "chat") {
        if (!context.chatKey) {
            throw new PermissionError("No active chat for the 'this chat' scope.");
        }
        if (isTempChatKey(context.chatKey) && !context.projectId) {
            throw new PermissionError("A project is required for a new chat permission.");
        }
        if (context.projectId && !(await getProject(context.projectId))) {
            throw new PermissionError("Project not found.", 404);
        }
        await setToolPermission(tool_name, "chat", context.chatKey, context.projectId);
        return { ok: true, level };
    }

    if (level === "project") {
        if (!context.projectId) throw new PermissionError("No active project for the 'this project' scope.");
        if (!(await getProject(context.projectId))) throw new PermissionError("Project not found.", 404);
        await setToolPermission(tool_name, "project", String(context.projectId), context.projectId);
        return { ok: true, level };
    }

    await setToolPermission(tool_name, "global", "0", null);
    return { ok: true, level };
}

/** Move a new chat's grants onto the real conversation id at creation time. */
export async function migrateChatPermissions(tempKey, convId, projectId) {
    if (!isTempChatKey(tempKey)) return { migrated: 0 };
    maybePrune();
    const result = await migrateTempPermissions(tempKey, convId, projectId);
    return { migrated: result.changes ?? 0 };
}
