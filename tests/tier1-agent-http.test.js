import test, { after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import request from "supertest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import esmock from "esmock";
import { registerApiRoutes } from "../src/routes/index.js";
import { appendEvent, createRun, getEventsAfter, updateRun } from "../src/db/agent-runs.repo.js";

const app = express();
app.use(express.json());
registerApiRoutes(app);

// Test fixtures go under the OS temp dir and are removed when the file ends —
// never into the user's home directory.
const tempDirs = [];
after(() => {
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

async function makeProjectChat({ agentMode = false, withProject = true } = {}) {
    let projectId = null;
    if (withProject) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gram-one-agent-http-"));
        tempDirs.push(dir);
        const p = await request(app).post("/api/projects").send({ name: "p", path: dir });
        projectId = p.body.id;
    }
    const body = {};
    if (projectId) body.project_id = projectId;
    if (agentMode) body.agent_mode = true;
    const chat = await request(app).post("/api/conversations").send(body);
    return { projectId, convId: chat.body.id };
}

test("agent HTTP: start accepts global chats and validates the message", async () => {
    // Stub the background runner so this test does not call a real model.
    const { registerApiRoutes: registerMocked } = await esmock("../src/routes/index.js", {}, {
        "../src/services/agent-runner.service.js": {
            startRun: () => 1,
            stopRun: async () => ({ ok: true }),
            approveRun: async () => ({ ok: false }),
            answerRun: async () => ({ ok: false })
        }
    });
    const mockApp = express();
    mockApp.use(express.json());
    registerMocked(mockApp);

    const { convId } = await makeProjectChat({ withProject: false });
    const global = await request(mockApp)
        .post(`/api/conversations/${convId}/agent/start`)
        .send({ message: "find the docs on the web", model: "m" });
    assert.equal(global.status, 200);
    assert.equal(global.body.runId, 1);

    const project = await makeProjectChat({ agentMode: true, withProject: true });
    const empty = await request(app)
        .post(`/api/conversations/${project.convId}/agent/start`)
        .send({ message: "  ", model: "m" });
    assert.equal(empty.status, 400);

    const wrongConv = await request(app)
        .get(`/api/conversations/${project.convId}/agent/stream`)
        .query({ runId: 999999, after: 0 });
    assert.equal(wrongConv.status, 404);
});

test("agent HTTP: streamed events carry the payload fields the UI reads", async () => {
    const { convId } = await makeProjectChat({ withProject: true });
    const runId = await createRun(convId, { model: "m", goal: "hi" });
    await appendEvent(runId, "delta", { content: "hello" });
    await appendEvent(runId, "done", {});
    await updateRun(runId, { status: "done" });

    const res = await request(app)
        .get(`/api/conversations/${convId}/agent/stream`)
        .query({ runId, after: 0 });

    assert.equal(res.status, 200);
    const dataLines = res.text.split("\n").filter(l => l.startsWith("data: ")).map(l => JSON.parse(l.slice(6)));
    const delta = dataLines.find(e => e.type === "delta");
    assert.equal(delta.content, "hello", "payload fields must be flattened, not nested under `payload`");
    assert.equal(delta.seq, 1);
});

test("agent HTTP: stream waits for the terminal event before closing", async () => {
    const { convId } = await makeProjectChat({ withProject: true });
    const runId = await createRun(convId, { model: "m", goal: "hi" });
    await appendEvent(runId, "delta", { content: "hi" });
    // Simulate the old race: status flips to done before the event is stored.
    await updateRun(runId, { status: "done" });
    setTimeout(() => { appendEvent(runId, "done", {}).catch(() => { }); }, 50);

    const res = await request(app)
        .get(`/api/conversations/${convId}/agent/stream`)
        .query({ runId, after: 0 })
        .timeout({ response: 2000, deadline: 3000 });

    assert.equal(res.status, 200);
    assert.match(res.text, /event: done/, "the browser must receive `done` before the stream closes");
});

test("agent HTTP: concurrent event writes keep their emission order", async () => {
    const { convId } = await makeProjectChat({ withProject: true });
    const runId = await createRun(convId, { model: "m", goal: "hi" });
    const parts = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L"];
    for (const content of parts) appendEvent(runId, "delta", { content }).catch(() => { });
    await new Promise(r => setTimeout(r, 200));
    const events = await getEventsAfter(runId, 0);
    assert.equal(
        events.filter(e => e.type === "delta").map(e => e.payload.content).join(""),
        parts.join("")
    );
});

test("agent HTTP: approve/answer/stop reject calls without a matching paused run", async () => {
    const { convId } = await makeProjectChat({ withProject: true });
    const approve = await request(app)
        .post(`/api/conversations/${convId}/agent/approve`)
        .send({ runId: 999999, allow: true });
    assert.equal(approve.status, 409);

    const answer = await request(app)
        .post(`/api/conversations/${convId}/agent/answer`)
        .send({ runId: 999999, answer: "x" });
    assert.equal(answer.status, 409);

    const stop = await request(app)
        .post(`/api/conversations/${convId}/agent/stop`)
        .send({ runId: 999999 });
    assert.equal(stop.body.ok, false);
});
