import test from "node:test";
import assert from "node:assert/strict";
import esmock from "esmock";

import { silentLog } from "./helpers.js";
import {
    injectMemoryTail,
    scopeFor,
    trimHistory
} from "../src/services/memory.service.js";

test("memory scope: projects are isolated and global chats use the global scope", () => {
    assert.deepEqual(scopeFor({ id: 1, project_id: 7 }), {
        scope: "project", scopeKey: "7", projectId: 7
    });
    assert.deepEqual(scopeFor({ id: 2, project_id: null }), {
        scope: "global", scopeKey: "0", projectId: null
    });
});

test("STM trim never leaves a tool result without its assistant call", () => {
    const messages = [
        { role: "user", content: "old" },
        { role: "assistant", content: "", tool_calls: [{ id: "tc-1" }] },
        { role: "tool", content: "result", tool_call_id: "tc-1" },
        { role: "user", content: "new" },
        { role: "assistant", content: "answer" }
    ];
    const trimmed = trimHistory(messages, 3);
    assert.deepEqual(trimmed.map(m => m.role), ["assistant", "tool", "user", "assistant"]);
    assert.equal(trimmed[0].tool_calls[0].id, "tc-1");
});

test("RAG context is injected into the last user message, not after tool results", () => {
    const messages = [
        { role: "user", content: "question" },
        { role: "assistant", content: "", tool_calls: [{ id: "tc-1" }] },
        { role: "tool", content: "result", tool_call_id: "tc-1" }
    ];
    const result = injectMemoryTail(messages, "<relevant_memory>...</relevant_memory>");
    assert.deepEqual(result.map(m => m.role), ["user", "assistant", "tool"]);
    assert.match(result[0].content, /<relevant_memory>/);
    assert.equal(result.at(-1).role, "tool");
    assert.equal(messages[0].content, "question", "input messages must not be mutated");
});

test("scoped retrieval filters out other projects, global chats and the current chat", async () => {
    const { getRelevantScopeMessages } = await esmock("../src/db/messages.repo.js", {
        "../src/db/index.js": {
            all: async () => [
                { id: 1, role: "assistant", content: "good", conversation_id: 11, project_id: 5, title: "A", created_at: 2 },
                { id: 2, role: "user", content: "other project", conversation_id: 12, project_id: 6, title: "B", created_at: 3 },
                { id: 3, role: "user", content: "current chat", conversation_id: 10, project_id: 5, title: "C", created_at: 4 },
                { id: 4, role: "user", content: "global", conversation_id: 13, project_id: null, title: "D", created_at: 5 }
            ],
            get: async () => ({ project_id: 5 }),
            getMessagesCollection: () => ({
                query: async () => ({
                    ids: [["1", "2", "3", "4"]],
                    distances: [[0.1, 0.1, 0.1, 0.1]],
                    metadatas: [[]], documents: [[]]
                })
            }),
            run: async () => ({ lastID: 1 })
        },
        "../src/logger.js": { log: silentLog }
    });

    const rows = await getRelevantScopeMessages(10, 5, [0.1, 0.2], 6);
    assert.deepEqual(rows.map(r => r.id), [1]);
    assert.equal(rows[0].content, "good");
});

test("buildMemoryContext combines summary, scoped chats and remembered facts", async () => {
    const { buildMemoryContext } = await esmock("../src/services/memory.service.js", {
        "../src/ai/embeddings.js": { embedText: async () => [0.1, 0.2] },
        "../src/ai/chat.js": { streamChat: async function* () { yield { type: "delta", content: "summary" }; } },
        "../src/db/index.js": { cosine: (a, b) => 0.9 },
        "../src/db/memory.repo.js": {
            getConversationMemory: async () => ({ summary: "Earlier we chose Express." }),
            saveConversationMemory: async () => {},
            listMemories: async () => [
                { id: 1, content: "User prefers dark mode", embedding: [0.1, 0.2], created_at: Math.floor(Date.now() / 1000) }
            ],
            saveMemoryFact: async () => 1
        },
        "../src/db/messages.repo.js": {
            getRelevantScopeMessages: async () => [
                { role: "assistant", content: "Use express.static", title: "Old chat", conversation_id: 9 }
            ],
            storeMessageEmbedding: async () => true
        },
        "../src/logger.js": { log: silentLog }
    });

    const tail = await buildMemoryContext({
        conv: { id: 10, project_id: 5 },
        goal: "continue the app",
        history: [{ id: 1, role: "user", content: "continue the app" }],
        queryEmbedding: [0.1, 0.2],
        model: "m"
    });
    assert.match(tail, /<conversation_summary>/);
    assert.match(tail, /Earlier we chose Express/);
    assert.match(tail, /<relevant_chats scope="project">/);
    assert.match(tail, /Old chat/);
    assert.match(tail, /<remembered_facts>/);
    assert.match(tail, /User prefers dark mode/);
});
