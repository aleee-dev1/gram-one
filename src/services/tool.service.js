import { saveMessage } from "../db/messages.repo.js";
import { getConversation } from "../db/conversations.repo.js";
import { getProject } from "../db/projects.repo.js";
import { executeTool } from "../mcp/manager.js";
import { NATIVE_SERVER, NATIVE_WEB_TOOLS } from "../tools/registry.js";
import { TYPED_RESULT } from "../tools/results.js";
import { log } from "../logger.js";
import { recordToolCall } from "./usage.service.js";

function asText(value) {
    if (typeof value === "string") return value;
    if (value == null) return "";
    try { return JSON.stringify(value); } catch { return String(value); }
}

function envelope(success, content, kind, data, text, meta = {}) {
    return { success, content, kind, data, text, meta };
}

/**
 * Normalizes a raw MCP tool result into the minimal
 * { success, content } format the LLM context expects.
 */
function normalizeToolResult(rawResult) {
    // Native tools already carry a typed descriptor. Keep it intact; `content`
    // stays as the human-facing text for backward compatibility.
    if (rawResult && typeof rawResult === "object" && rawResult[TYPED_RESULT]) {
        const text = asText(rawResult.text);
        return envelope(rawResult.success, text, rawResult.kind, rawResult.data, text, rawResult.meta || {});
    }

    let cleanResult = { success: true, content: rawResult };

    if (rawResult && typeof rawResult === 'object' && !Array.isArray(rawResult)) {
        // Check for explicit standard MCP error flags
        if (rawResult.isError) cleanResult.success = false;

        if (Array.isArray(rawResult.content)) {
            // Extract text from standard MCP content array wrapper
            const textResults = rawResult.content
                .filter(c => c.type === "text")
                .map(c => c.text)
                .join("\n");

            // Parse the inner text block to see if it matches the custom format
            try {
                const innerParsed = JSON.parse(textResults);
                if (innerParsed && typeof innerParsed === 'object' && ('success' in innerParsed || 'content' in innerParsed)) {
                    if ('success' in innerParsed) cleanResult.success = innerParsed.success;
                    if ('content' in innerParsed) cleanResult.content = innerParsed.content;
                } else {
                    cleanResult.content = textResults;
                }
            } catch (e) {
                // Fallback to plain extracted text if not valid JSON
                cleanResult.content = textResults;
            }
        } else if (rawResult.content !== undefined && rawResult.content !== null) {
            // Extended MCP servers and native handlers often return {content}
            // directly as a string or object — unwrap it instead of handing the
            // whole envelope back to the model.
            cleanResult.content = rawResult.content;
        } else if (rawResult.error) {
            // Check for fallback errors
            cleanResult.success = false;
            cleanResult.content = rawResult.error;
        }
    }

    // External MCP tools never provide a renderer hint — force plain text.
    const text = asText(cleanResult.content);
    return envelope(cleanResult.success, cleanResult.content, "text", cleanResult.content, text, {});
}

/**
 * Executes a tool call and persists the (normalized) result as a
 * tool message so the LLM gets clean context.
 *
 * @returns {{ success: boolean, content: any }} normalized result
 */
export async function runToolCall({ convId, name, toolCallId, args, denied = false }) {
    const started = performance.now();
    const [serverName, toolName] = (name || "").split("__");
    let outcome = { success: false, denied: false };
    const finish = (result, isDenied = false) => {
        outcome = { success: !!result?.success, denied: isDenied };
        return result;
    };

    try {
        let parsedArgs = args;
        if (typeof args === "string") {
            try { parsedArgs = JSON.parse(args); } catch (e) { }
        }

        // If the frontend explicitly passed a denial error as arguments
        if (denied || (parsedArgs && parsedArgs.error === "User denied tool execution")) {
            const deniedResult = { success: false, content: "User denied tool execution" };
            await saveMessage(convId, "tool", JSON.stringify(deniedResult), 0, 0, { tool_call_id: toolCallId, tool_name: name });
            return finish(deniedResult, true);
        }

        // Global chats (no project) have no tool access except the native
        // web tools (search/scrape).
        const conv = await getConversation(convId);
        const isWebTool = serverName === NATIVE_SERVER && NATIVE_WEB_TOOLS.has(toolName);
        if (!conv?.project_id && !isWebTool) {
            const deniedResult = { success: false, content: "Tools are only available in project chats (web search excepted)." };
            if (toolCallId && name) {
                await saveMessage(convId, "tool", JSON.stringify(deniedResult), 0, 0, { tool_call_id: toolCallId, tool_name: name });
            }
            return finish(deniedResult, true);
        }

        // Native filesystem/shell tools are scoped to the current project's
        // set path — every call is refused above it. Web tools need no scope.
        let ctx = {};
        if (serverName === NATIVE_SERVER && conv?.project_id) {
            const project = await getProject(conv.project_id);
            ctx = { projectPath: project?.path || null };
        }

        const rawResult = await executeTool(serverName, toolName, parsedArgs, ctx);
        // Full raw tool output goes to server.log only.
        log.detail("tools", `rawResult (${name}): ${JSON.stringify(rawResult)}`);

        const cleanResult = normalizeToolResult(rawResult);

        // save the filtered tool response to the database so the LLM gets clean context
        await saveMessage(convId, "tool", JSON.stringify(cleanResult), 0, 0, { tool_call_id: toolCallId, tool_name: name });
        return finish(cleanResult);
    } catch (err) {
        // Make sure hard crashes still adhere to the same minimal format for the AI context
        const errorResult = { success: false, content: err.message };

        if (toolCallId && name) {
            await saveMessage(convId, "tool", JSON.stringify(errorResult), 0, 0, { tool_call_id: toolCallId, tool_name: name });
        }
        throw err;
    } finally {
        // One choke point for every outcome: success, denial, gate refusal or
        // crash. Never let usage recording change the tool result.
        void recordToolCall({
            server: serverName || "unknown",
            tool: toolName || "unknown",
            success: outcome.success,
            denied: outcome.denied,
            durationMs: performance.now() - started,
            conversationId: convId || null,
            runId: null
        });
    }
}
