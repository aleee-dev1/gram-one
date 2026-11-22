import { getToolsCached } from "./tool-cache.service.js";
import { NATIVE_SERVER, NATIVE_WEB_TOOLS } from "../tools/registry.js";

// ── web access for global chats ──────────────────────────────────────────────
// Global chats have no MCP access except the native web tools, which are
// always available to them.

/**
 * Tools for a global chat with web access enabled: the native web tools from
 * the shared tool cache. Empty when the native pack is disabled or has no
 * indexed tools.
 */
export async function getWebSearchTools() {
    const tools = await getToolsCached();
    return tools.filter(t =>
        t.function.name.startsWith(`${NATIVE_SERVER}__`) &&
        NATIVE_WEB_TOOLS.has(t.function.name.replace(`${NATIVE_SERVER}__`, ""))
    );
}
