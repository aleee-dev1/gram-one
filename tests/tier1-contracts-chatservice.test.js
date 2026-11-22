import test from "node:test";
import assert from "node:assert/strict";

import { toApiMessages } from "../src/services/chat.service.js";

// The single-step chat turn was removed; chat.service.js now only maps stored
// messages to the provider shape for the agent loop.

test("toApiMessages: maps tool envelopes and call metadata", () => {
    const messages = toApiMessages([
        { role: "user", content: "go" },
        {
            role: "assistant", content: "",
            tool_calls: [{ id: "tc-1", function: { name: "native__search", arguments: "{}" } }]
        },
        {
            role: "tool",
            content: JSON.stringify({ text: "compact result", content: "full result" }),
            tool_call_id: "tc-1", tool_name: "native__search"
        }
    ]);
    assert.equal(messages[2].content, "compact result");
    assert.equal(messages[2].tool_call_id, "tc-1");
    assert.equal(messages[2].name, "native__search");
    assert.equal(messages[1].tool_calls[0].id, "tc-1");
});

test("toApiMessages: drops assistant tool calls that never got a result", () => {
    const messages = toApiMessages([
        { role: "user", content: "go" },
        {
            role: "assistant", content: "",
            tool_calls: [{ id: "answered", function: { name: "a", arguments: "{}" } },
                         { id: "orphan", function: { name: "b", arguments: "{}" } }]
        },
        { role: "tool", content: "{}", tool_call_id: "answered" }
    ]);
    assert.equal(messages[1].tool_calls.length, 1);
    assert.equal(messages[1].tool_calls[0].id, "answered");
});
