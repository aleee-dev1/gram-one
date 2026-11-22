import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import express from "express";
import request from "supertest";

import { initDb, get, run } from "../src/db/index.js";
import { registerApiRoutes } from "../src/routes/index.js";
import * as projects from "../src/db/projects.repo.js";
import * as conversations from "../src/db/conversations.repo.js";
import * as permsRepo from "../src/db/tool-permissions.repo.js";
import * as perms from "../src/services/tool-permission.service.js";

const TOOL = "native__run";
let seq = 0;

async function seed() {
    await initDb();
    await run(
        "INSERT OR IGNORE INTO mcp_tools (server_name, tool_name, description, parameters, embedding) VALUES (?, ?, ?, ?, ?)",
        ["native", "run", "Run a command", "{}", "[0.1,0.2]"]
    );
    const unique = `${process.pid}-${++seq}`;
    const projectId = await projects.createProject(`perm-proj-${unique}`, `/tmp/perm-proj-${unique}`);
    const convId = await conversations.createConversation(null, projectId);
    return { projectId, convId };
}

function makeApp() {
    const app = express();
    app.use(express.json());
    registerApiRoutes(app);
    return app;
}

test("permissions: a tool has one grant, scoped to chat / project / global", async () => {
    const { projectId, convId } = await seed();
    const context = { chatKey: String(convId), projectId };

    await assert.rejects(perms.setPermission({ tool_name: "missing__tool", level: "global" }), /Unknown tool/);
    await assert.rejects(perms.setPermission({ tool_name: TOOL, level: "sometimes" }), /Invalid permission level/);

    await perms.setPermission({ tool_name: TOOL, level: "chat", conversation_id: convId });
    assert.equal((await perms.getEffectiveLevels(context))[TOOL], "chat");
    assert.ok((await perms.getAutoAllowedToolNames(context)).has(TOOL));

    await perms.setPermission({ tool_name: TOOL, level: "project", project_id: projectId });
    assert.equal((await perms.getEffectiveLevels(context))[TOOL], "project");

    await perms.setPermission({ tool_name: TOOL, level: "global" });
    assert.equal((await perms.getEffectiveLevels(context))[TOOL], "global");
    assert.equal((await perms.getEffectiveLevels({ chatKey: null, projectId: null }))[TOOL], "global");
    assert.equal((await permsRepo.listToolPermissions()).length, 1, "exactly one row per tool");

    await perms.setPermission({ tool_name: TOOL, level: "confirm" });
    assert.equal((await perms.getEffectiveLevels(context))[TOOL], undefined);
    assert.equal((await perms.getAutoAllowedToolNames(context)).size, 0);
});

test("permissions: a new chat's temp key is migrated to the real conversation id", async () => {
    const { projectId } = await seed();
    const tempKey = `tmp_${crypto.randomUUID()}`;

    await perms.setPermission({ tool_name: TOOL, level: "chat", chat_scope_key: tempKey, project_id: projectId });
    assert.equal((await perms.getEffectiveLevels({ chatKey: tempKey, projectId }))[TOOL], "chat");

    const newConvId = await conversations.createConversation(null, projectId);
    await perms.migrateChatPermissions(tempKey, newConvId, projectId);

    assert.equal((await perms.getEffectiveLevels({ chatKey: tempKey, projectId }))[TOOL], undefined);
    assert.equal((await perms.getEffectiveLevels({ chatKey: String(newConvId), projectId }))[TOOL], "chat");

    await permsRepo.pruneTempPermissions(0);
    assert.equal(await get("SELECT 1 FROM tool_permissions WHERE scope_key LIKE 'tmp_%'"), undefined);
});

test("HTTP: GET/PUT tool permissions validate input and persist", async () => {
    const { projectId, convId } = await seed();
    const app = makeApp();

    const bad = await request(app).put("/api/tool-permissions").send({ tool_name: TOOL, level: "bogus" });
    assert.equal(bad.status, 400);

    const ok = await request(app).put("/api/tool-permissions").send({
        tool_name: TOOL, level: "chat", conversation_id: convId
    });
    assert.equal(ok.status, 200);

    const read = await request(app).get(`/api/tool-permissions?conversation_id=${convId}&project_id=${projectId}`);
    assert.equal(read.status, 200);
    assert.equal(read.body.levels[TOOL], "chat");

    await perms.setPermission({ tool_name: TOOL, level: "confirm" });
});

test("permission resolution: auto-allowed tools are scoped for the agent loop", async () => {
    const { convId } = await seed();
    await perms.setPermission({ tool_name: TOOL, level: "global" });
    const allowed = await perms.getAutoAllowedToolNames(await perms.contextForConversation(convId));
    assert.equal(allowed.has(TOOL), true);

    await perms.setPermission({ tool_name: TOOL, level: "confirm" });
    const none = await perms.getAutoAllowedToolNames(await perms.contextForConversation(convId));
    assert.equal(none.has(TOOL), false);
});

test("cleanup: deleting a conversation or project removes its permission rows", async () => {
    const { projectId, convId } = await seed();
    await perms.setPermission({ tool_name: TOOL, level: "chat", conversation_id: convId });
    await conversations.deleteConversation(convId);
    assert.equal(await get("SELECT 1 FROM tool_permissions WHERE scope_key = ?", [String(convId)]), undefined);

    await perms.setPermission({ tool_name: TOOL, level: "project", project_id: projectId });
    await projects.deleteProject(projectId);
    assert.equal(await get("SELECT 1 FROM tool_permissions WHERE scope_key = ?", [String(projectId)]), undefined);
});
