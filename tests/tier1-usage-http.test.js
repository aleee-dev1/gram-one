import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import request from "supertest";

import { initDb } from "../src/db/index.js";
import { registerApiRoutes } from "../src/routes/index.js";
import { recordToken } from "../src/db/usage.repo.js";

function makeApp() {
    const app = express();
    app.use(express.json());
    registerApiRoutes(app);
    return app;
}

let ready = false;
async function setup() {
    if (!ready) {
        await initDb();
        ready = true;
    }
    return makeApp();
}

test("usage HTTP: settings are readable and validated", async () => {
    const app = await setup();
    const get = await request(app).get("/api/usage/settings");
    assert.equal(get.status, 200);
    assert.equal(get.body.master, true);
    assert.equal(typeof get.body.metrics.llm_tokens, "boolean");

    const bad = await request(app).put("/api/usage/settings").send({ metrics: ["nope"] });
    assert.equal(bad.status, 400);
    assert.ok(bad.body.error);

    const put = await request(app).put("/api/usage/settings").send({ metrics: { tools: false } });
    assert.equal(put.status, 200);
    assert.equal(put.body.metrics.tools, false);

    await request(app).put("/api/usage/settings").send({ metrics: { tools: true } });
});

test("usage HTTP: filters and overview expose the dashboard payload", async () => {
    const app = await setup();
    const filters = await request(app).get("/api/usage/filters");
    assert.equal(filters.status, 200);
    assert.ok(Array.isArray(filters.body.llm));
    assert.ok(Array.isArray(filters.body.embedding));
    assert.ok(Array.isArray(filters.body.tools));

    await recordToken({ kind: "llm", provider: "HTTP-Provider", model: "m-http", prompt: 3, completion: 2 });
    const overview = await request(app).get("/api/usage/overview?range=all&provider=HTTP-Provider&model=m-http");
    assert.equal(overview.status, 200);
    assert.equal(overview.body.cards.llm_tokens.totals.total_tokens, 5);
    assert.ok(Array.isArray(overview.body.cards.uptime.sessions));
    assert.ok(overview.body.cards.app_status.components.length >= 1);

    const daily = await request(app).get("/api/usage/overview?range=daily");
    assert.equal(daily.status, 200);
    assert.equal(daily.body.window.bucket, "day");
});

test("usage HTTP: clear requires explicit confirmation and wipes history", async () => {
    const app = await setup();
    const unconfirmed = await request(app).delete("/api/usage").send({});
    assert.equal(unconfirmed.status, 400);

    const confirmed = await request(app).delete("/api/usage").send({ confirm: true });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.body.success, true);

    const after = await request(app).get("/api/usage/overview?range=all");
    assert.equal(after.body.cards.llm_tokens.totals.calls, 0);
});
