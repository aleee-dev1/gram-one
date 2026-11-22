import crypto from "crypto";
import {
    getMcpServerMeta,
    updateMcpServerMeta,
    clearMcpTools,
    saveMcpTool
} from "../db/mcp.repo.js";
import { embedText } from "../ai/embeddings.js";
import { log } from "../logger.js";
import { clients } from "./registry.js";
import { reindexNativeTools } from "../tools/registry.js";

// ── tool indexing ────────────────────────────────────────────────────────────

export function withTimeout(promise, ms, label = "Operation") {
    let timer;
    const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

export async function indexTools(serverName, client, hash, onProgress = null) {
    const meta = await getMcpServerMeta(serverName);

    if (meta && meta.shasum === hash) {
        log.detail("mcp", `Tools for ${serverName} up to date (hash match).`);
        return 0;
    }

    log.detail("mcp", `Updating tools for ${serverName}...`);

    await clearMcpTools(serverName);

    const res = await withTimeout(client.listTools(), 15000, `listTools for ${serverName}`);
    const tools = res?.tools || [];

    log.detail("mcp", `Loaded tools for ${serverName} (${tools.length}): ${tools.map(t => t.name).join(", ") || "None"}`);

    for (const tool of tools) {
        const details = `${tool.name}: ${tool.description}`;
        let embedding = null;
        try {
            embedding = await embedText(details);
        } catch (err) {
            log.warn("mcp", `Failed embedding for tool ${tool.name}: ${err.message}`);
        }

        await saveMcpTool(
            serverName,
            tool.name,
            tool.description,
            tool.inputSchema || {
                type: "object",
                properties: {}
            },
            embedding
        );

        onProgress?.(tool.name, serverName);
    }

    await updateMcpServerMeta(serverName, hash);

    return tools.length;
}

/**
 * Forces a re-index of every connected server's tools (re-embeds
 * descriptions with the current embedding config). Used after the
 * embedding settings change, since stored tool embeddings become
 * incomparable when the embedding model/dimensions change.
 */
export async function reindexAllTools(onProgress = null) {
    let servers = 0;
    let tools = 0;

    // Native tools have no client — re-embed them straight from the registry.
    try {
        tools += await reindexNativeTools(onProgress);
        servers++;
    } catch (err) {
        log.error("mcp", "Could not re-index native tools");
        log.detail("mcp", `native: ${err.stack || err.message}`);
    }

    for (const [serverName, client] of Object.entries(clients)) {
        try {
            // Random hash ≠ stored shasum → indexTools re-embeds and saves
            const count = await indexTools(serverName, client, crypto.randomBytes(16).toString("hex"), onProgress);
            tools += count || 0;
            servers++;
        } catch (err) {
            log.error("mcp", `Could not re-index ${serverName} mcp server`);
            log.detail("mcp", `${serverName}: ${err.stack || err.message}`);
        }
    }
    if (servers > 0) {
        log.ok("mcp", `Re indexed ${servers} mcp servers and ${tools} tools`);
    }
    return { servers, tools };
}

/**
 * Counts the tools currently exposed by all connected MCP servers (live
 * listTools, not the stored mcp_tools snapshot). Used to size a full
 * re-index accurately — stored and live tool lists can differ.
 */
export async function countAllTools() {
    let count = 0;
    for (const [serverName, client] of Object.entries(clients)) {
        try {
            const res = await withTimeout(client.listTools(), 15000, `listTools for ${serverName}`);
            count += res?.tools?.length || 0;
        } catch (err) {
            log.error("mcp", `Failed to count tools for ${serverName}: ${err.message}`);
        }
    }
    return count;
}
