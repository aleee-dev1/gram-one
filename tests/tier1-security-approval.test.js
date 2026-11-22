import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import request from "supertest";
import { mock } from "node:test";

import * as approval from "../src/services/tool-approval.service.js";

const CALL = {
    id: "tc-1",
    function: { name: "native__run", arguments: '{"cmd":"pwd"}' }
};

test("approval: a queued call can be consumed once with identical args and token", () => {
    approval.clearPendingForConversation(1);
    const token = approval.queueToolCalls(1, [CALL]);
    assert.match(token, /^[0-9a-f]{32}$/);
    assert.equal(approval.pendingCount(), 1);

    assert.deepEqual(approval.consumeApproval(1, "tc-1", "native__run", '{"cmd": "pwd"}', token), { ok: true });
    assert.equal(approval.pendingCount(), 0);
    assert.match(approval.consumeApproval(1, "tc-1", "native__run", '{"cmd":"pwd"}', token).reason, /No pending/);
});

test("approval: renamed or tampered calls are refused and consumed", () => {
    approval.clearPendingForConversation(2);
    let token = approval.queueToolCalls(2, [CALL]);
    const renamed = approval.consumeApproval(2, "tc-1", "native__delete_file", '{"cmd":"pwd"}', token);
    assert.equal(renamed.ok, false);
    assert.match(renamed.reason, /name does not match/);

    token = approval.queueToolCalls(2, [CALL]);
    const tampered = approval.consumeApproval(2, "tc-1", "native__run", '{"cmd":"rm -rf /"}', token);
    assert.equal(tampered.ok, false);
    assert.match(tampered.reason, /arguments were changed/);
    assert.equal(approval.pendingCount(), 0, "a refused decision consumes the pending call");
});

test("approval: a missing or wrong token is refused", () => {
    approval.clearPendingForConversation(20);
    const token = approval.queueToolCalls(20, [CALL]);
    assert.match(approval.consumeApproval(20, "tc-1", "native__run", '{"cmd":"pwd"}').reason, /Invalid approval token/);

    approval.queueToolCalls(20, [CALL]);
    assert.match(approval.consumeApproval(20, "tc-1", "native__run", '{"cmd":"pwd"}', "guess").reason, /Invalid approval token/);
    approval.clearPendingForConversation(20);
});

test("approval: the UI denial sentinel is accepted and consumes the call", () => {
    approval.clearPendingForConversation(3);
    const token = approval.queueToolCalls(3, [CALL]);
    assert.deepEqual(
        approval.consumeApproval(3, "tc-1", "native__run", '{"error": "User denied tool execution"}', token),
        { ok: true }
    );
    assert.equal(approval.pendingCount(), 0);
});

test("approval: pending calls expire and are cleared with the conversation", () => {
    const now = 1_000_000;
    const restoreNow = mock.method(Date, "now", () => now);
    try {
        approval.clearPendingForConversation(4);
        const token = approval.queueToolCalls(4, [CALL]);
        const restoreLater = mock.method(Date, "now", () => now + 16 * 60 * 1000);
        try {
            assert.equal(approval.pendingCount(), 0);
            assert.equal(approval.consumeApproval(4, "tc-1", "native__run", '{"cmd":"pwd"}', token).ok, false);
        } finally { restoreLater(); }
    } finally { restoreNow(); }

    const token5 = approval.queueToolCalls(5, [CALL]);
    approval.clearPendingForConversation(5);
    assert.equal(approval.consumeApproval(5, "tc-1", "native__run", '{"cmd":"pwd"}', token5).ok, false);
});

// ── the old assistant flow is gone ────────────────────────────────────────────

test("the stale assistant endpoints no longer exist", async () => {
    const { registerApiRoutes } = await import("../src/routes/index.js");
    const app = express();
    app.use(express.json());
    registerApiRoutes(app);

    const chat = await request(app).post("/api/conversations/1/chat").send({ message: "hi" });
    assert.equal(chat.status, 404);
    const exec = await request(app).post("/api/conversations/1/execute_tool").send({});
    assert.equal(exec.status, 404);
    const mode = await request(app).put("/api/conversations/1/mode").send({ mode: "agent" });
    assert.equal(mode.status, 404);
});
