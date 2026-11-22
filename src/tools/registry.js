// ── native tool registry ─────────────────────────────────────────────────────
// In-process tools that bypass the MCP stdio transport entirely. They live in
// the same mcp_tools table (server_name = "native") so the existing pipeline
// works unchanged: descriptions are embedded at index time, the tool cache
// ranks them per turn, and the frontend shows them as a built-in pack.
//
// The only genuinely MCP-specific steps are discovery (listTools) and
// execution (callTool). Native tools replace both with a plain JS registry:
// definitions are imported directly and execute() is called in-process.

import crypto from "crypto";
import {
    getMcpServerMeta,
    updateMcpServerMeta,
    ensureMcpServerEnabled,
    clearMcpTools,
    saveMcpTool
} from "../db/mcp.repo.js";
import { embedText } from "../ai/embeddings.js";
import { log } from "../logger.js";
import fsTools from "./fs-tools.js";
import webTools from "./web-tools.js";
import shellTools from "./shell-tools.js";
import { describeNative, typedEnvelope, TYPED_RESULT } from "./results.js";

export const NATIVE_SERVER = "native";

// Web tools stay available in global chats (no project) — the only native
// tools with that privilege. Consumed by the gate in tool.service.js and by
// the "Web Search" chip path in websearch.service.js.
export const NATIVE_WEB_TOOLS = new Set(["search", "scrape"]);

const nativeTools = [...fsTools, ...webTools, ...shellTools];
const byName = new Map(nativeTools.map(t => [t.name, t]));

// ── discovery ────────────────────────────────────────────────────────────────

/** Tool definitions in MCP listTools shape (name, description, inputSchema). */
export function getNativeToolDefs() {
    return nativeTools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
}

// ── execution ────────────────────────────────────────────────────────────────

/**
 * Executes a native tool in-process and returns a typed envelope:
 *   { success, kind, data, text, meta }
 *
 * `data` drives the UI renderer; `text` is the compact channel the model sees.
 * Handlers keep their original return shapes — describeNative() maps them to
 * a renderer hint by tool name, so no renderer info is ever trusted from an
 * external MCP server.
 */
export async function executeNativeTool(toolName, args = {}, ctx = {}) {
    const tool = byName.get(toolName);
    if (!tool) throw new Error(`Unknown native tool '${toolName}'`);

    try {
        // Surface missing required arguments as tool errors the model can
        // recover from, instead of throwing deep inside a handler.
        for (const req of tool.inputSchema?.required || []) {
            if (args[req] === undefined) {
                throw new Error(`Missing required argument: ${req}`);
            }
        }

        const raw = await tool.execute(args, ctx);
        if (raw && typeof raw === "object" && raw[TYPED_RESULT]) return raw;

        // Shell-style { success, content } is an explicit success flag with
        // the real payload in `content`; everything else is a plain payload.
        const hasFlag = raw && typeof raw === "object" && "success" in raw && "content" in raw;
        const success = hasFlag ? !!raw.success : true;
        const payload = hasFlag ? raw.content : raw;
        return typedEnvelope(describeNative(toolName, payload, args, success), success);
    } catch (e) {
        log.detail("tools", `native tool ${toolName} failed: ${e.message}`);
        return typedEnvelope(
            { kind: "text", data: e.message, text: e.message, meta: { tool: toolName } },
            false
        );
    }
}

// ── indexing ─────────────────────────────────────────────────────────────────

// Hash of the tool definitions — the native equivalent of the stdio servers'
// file-content shasum. A change to any name/description/schema re-indexes.
function definitionsHash() {
    return crypto
        .createHash("sha256")
        .update(JSON.stringify(getNativeToolDefs()))
        .digest("hex");
}

/**
 * Indexes native tools into mcp_tools with embeddings, exactly like
 * indexTools does for MCP servers. Hash-skipped when nothing changed.
 *
 * @param {{ force?: boolean, onProgress?: (toolName: string) => void }} opts
 *   force re-indexes even on hash match (used after embedding config changes).
 * @returns {Promise<number>} number of tools (re)indexed
 */
export async function indexNativeTools({ force = false, onProgress = null } = {}) {
    const hash = definitionsHash();
    const meta = await getMcpServerMeta(NATIVE_SERVER);

    // The meta row must exist and be enabled for the tool cache to pick the
    // tools up — but a user's explicit disable (existing row) is respected.
    await ensureMcpServerEnabled(NATIVE_SERVER);

    if (!force && meta && meta.shasum === hash) {
        log.detail("mcp", "Native tools up to date (hash match).");
        return 0;
    }

    log.detail("mcp", "Indexing native tools...");

    await clearMcpTools(NATIVE_SERVER);

    for (const tool of nativeTools) {
        const details = `${tool.name}: ${tool.description}`;
        let embedding = null;
        try {
            embedding = await embedText(details);
        } catch (err) {
            log.warn("mcp", `Failed embedding for native tool ${tool.name}: ${err.message}`);
        }

        await saveMcpTool(NATIVE_SERVER, tool.name, tool.description, tool.inputSchema, embedding);

        onProgress?.(tool.name, NATIVE_SERVER);
    }

    await updateMcpServerMeta(NATIVE_SERVER, hash);

    return nativeTools.length;
}

/** Forced re-index (re-embeds descriptions). Used by reindexAllTools. */
export async function reindexNativeTools(onProgress = null) {
    return indexNativeTools({ force: true, onProgress });
}
