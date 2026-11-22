import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import request from "supertest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

import { registerApiRoutes } from "../src/routes/index.js";
import { appendEvent, createRun, updateRun } from "../src/db/agent-runs.repo.js";

function makeApp() {
    const app = express();
    app.use(express.json());
    registerApiRoutes(app);
    return app;
}

let seq = 0;
const unique = p => `${p}-${process.pid}-${++seq}`;

test("validation: profiles reject missing fields (400, {error})", async () => {
    const app = makeApp();
    const post = await request(app).post("/api/profiles").send({});
    assert.equal(post.status, 400);
    assert.deepEqual(post.body, { error: "Missing name or system prompt" });

    const put = await request(app).put("/api/profiles/1").send({ name: "x" });
    assert.equal(put.status, 400);
    assert.deepEqual(put.body, { error: "Missing name or system prompt" });
});

test("validation: providers reject missing fields, bad URL, bad selection", async () => {
    const app = makeApp();
    const missing = await request(app).post("/api/providers").send({});
    assert.equal(missing.status, 400);
    assert.deepEqual(missing.body, { success: false, error: "Missing required fields" });

    const badUrl = await request(app).post("/api/providers").send({
        name: "p", baseUrl: "not a url", apiKeyEnv: "K", models: [{ model_id: "m" }]
    });
    assert.equal(badUrl.status, 400);
    assert.equal(badUrl.body.error, "Invalid base URL");

    const selection = await request(app).post("/api/model-selection").send({ models: [{}] });
    assert.equal(selection.status, 400);
    assert.deepEqual(selection.body, { error: "No models selected" });
});

test("validation: projects reject empty input, duplicate paths conflict", async () => {
    const app = makeApp();
    const empty = await request(app).post("/api/projects").send({ name: "   ", path: "" });
    assert.equal(empty.status, 400);
    assert.deepEqual(empty.body, { error: "Name and path are required" });

    const nothing = await request(app).put("/api/projects/1").send({});
    assert.equal(nothing.status, 400);
    assert.deepEqual(nothing.body, { error: "Nothing to update" });

    const dir = unique("/tmp/proj");
    const first = await request(app).post("/api/projects").send({ name: "p", path: dir });
    assert.equal(first.status, 200);
    assert.equal(typeof first.body.id, "number");
    const duplicate = await request(app).post("/api/projects").send({ name: "p2", path: dir });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.body.error, "A project with this path already exists");
});

test("validation: blank search returns empty results", async () => {
    const app = makeApp();
    const search = await request(app).get("/api/search?q=");
    assert.equal(search.status, 200);
    assert.deepEqual(search.body, { results: [] });
});

test("routing: /projects/browse takes precedence over /projects/:id", async () => {
    const app = makeApp();
    // The picker is sandboxed to home, so fixtures must live there.
    const dir = fs.mkdtempSync(path.join(os.homedir(), "gram-one-browse-"));
    try {
        fs.mkdirSync(path.join(dir, "alpha"));
        fs.mkdirSync(path.join(dir, ".hidden"));
        fs.writeFileSync(path.join(dir, "file.txt"), "x");

        const res = await request(app).get("/api/projects/browse").query({ path: dir });
        assert.equal(res.status, 200);
        assert.equal(res.body.path, dir);
        assert.deepEqual(res.body.dirs, ["alpha"]); // folders only, hidden skipped
        assert.equal(res.body.parent, path.dirname(dir));

        const bad = await request(app).get("/api/projects/browse").query({ path: "/no/such/dir" });
        assert.equal(bad.status, 400);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("browse: sandbox to home — no paths above home, no symlink escapes", async () => {
    const app = makeApp();
    const home = fs.realpathSync(os.homedir());
    const dir = fs.mkdtempSync(path.join(home, "gram-one-browse-sandbox-"));
    const link = path.join(dir, "escape");
    try {
        fs.symlinkSync("/", link, "dir");

        for (const outside of ["/", path.dirname(home), link]) {
            const res = await request(app).get("/api/projects/browse").query({ path: outside });
            assert.equal(res.status, 400, `expected ${outside} to be rejected`);
            assert.deepEqual(res.body, { error: "Folder is outside your home directory" });
        }

        // Home itself is allowed, but has no parent to navigate up to.
        const atHome = await request(app).get("/api/projects/browse").query({ path: home });
        assert.equal(atHome.status, 200);
        assert.equal(atHome.body.parent, null);
    } finally {
        fs.rmSync(link, { force: true }); // never follow the symlink during cleanup
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("not-found and config fallbacks", async () => {
    const app = makeApp();
    const provider = await request(app).get("/api/providers/999999");
    assert.equal(provider.status, 404);
    assert.deepEqual(provider.body, { error: "Provider not found" });

    const project = await request(app).get("/api/projects/999999");
    assert.equal(project.status, 404);
    assert.deepEqual(project.body, { error: "Project not found" });

    const config = await request(app).get("/api/config");
    assert.equal(config.status, 200);
    assert.equal(typeof config.body.rate_limit, "number");
    assert.ok("tavily_api_key_env" in config.body);

    const progress = await request(app).get("/api/embeddings/reindex/progress");
    assert.equal(progress.status, 200);
});

test("success shapes: profile/conversation CRUD over the real DB", async () => {
    const app = makeApp();
    const name = unique("profile");
    const created = await request(app).post("/api/profiles").send({ name, systemPrompt: "sys" });
    assert.equal(created.status, 200);
    assert.equal(typeof created.body.id, "number");

    const listed = await request(app).get("/api/profiles");
    assert.ok(listed.body.some(p => p.id === created.body.id && p.name === name));

    const updated = await request(app).put(`/api/profiles/${created.body.id}`).send({ name: name + "2", systemPrompt: "sys2" });
    assert.deepEqual(updated.body, { ok: true });

    const conv = await request(app).post("/api/conversations").send({});
    assert.equal(conv.status, 200);
    assert.equal(typeof conv.body.id, "number");

    const msgs = await request(app).get(`/api/conversations/${conv.body.id}/messages`);
    assert.deepEqual(msgs.body, []);

    const del = await request(app).delete(`/api/conversations/${conv.body.id}`);
    assert.deepEqual(del.body, { ok: true });

    const delProfile = await request(app).delete(`/api/profiles/${created.body.id}`);
    assert.deepEqual(delProfile.body, { ok: true });
});

test("SSE framing: agent stream sends named events with replay cursors", async () => {
    const app = makeApp();
    const chat = await request(app).post("/api/conversations").send({});
    const runId = await createRun(chat.body.id, { model: "m", goal: "hi" });
    await appendEvent(runId, "delta", { content: "hi" });
    await appendEvent(runId, "done", {});
    await updateRun(runId, { status: "done" });

    const res = await request(app)
        .get(`/api/conversations/${chat.body.id}/agent/stream`)
        .query({ runId, after: 0 });
    assert.equal(res.status, 200);
    assert.match(res.headers["content-type"], /text\/event-stream/);
    assert.equal(res.headers["cache-control"], "no-cache, no-transform");
    assert.equal(res.headers["x-accel-buffering"], "no");
    assert.match(res.text, /event: delta/);
    assert.match(res.text, /"seq":1/);
    assert.match(res.text, /event: done/);
});
