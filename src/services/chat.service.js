// Shared message mapping for the agent loop.
//
// The old single-step chat turn and its RAG/ranking pipeline lived here; all
// turns now go through agent-runner.service.js. Only the stored-message →
// provider-message mapping remains, used by the agent loop for every call.

/**
 * Maps stored messages to the provider's message shape. Tool messages keep a
 * rich envelope for the UI; the model only sees the compact `text` channel
 * (legacy rows use `content`).
 *
 * An assistant turn that declared tool calls is only valid if every call has
 * a matching tool result. An abandoned or denied call can leave declarations
 * behind; drop those so the provider never sees a dangling tool_call_id.
 */
export function toApiMessages(prior) {
    const answeredCalls = new Set(
        (prior || [])
            .filter(m => m.role === "tool" && m.tool_call_id)
            .map(m => m.tool_call_id)
    );
    return (prior || []).map(m => {
        const msg = { role: m.role, content: m.content || "" };
        if (m.role === "tool") {
            try {
                const p = JSON.parse(m.content);
                if (p && typeof p === "object") {
                    msg.content = typeof p.text === "string" ? p.text
                        : typeof p.content === "string" ? p.content
                            : msg.content;
                }
            } catch { /* plain-text tool message */ }
        }
        if (m.tool_calls) {
            const answered = m.tool_calls.filter(tc => answeredCalls.has(tc.id));
            if (answered.length) msg.tool_calls = answered;
        }
        if (m.tool_call_id) msg.tool_call_id = m.tool_call_id;
        if (m.tool_name) msg.name = m.tool_name;
        return msg;
    });
}
