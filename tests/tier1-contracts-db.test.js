import test from "node:test";
import assert from "node:assert/strict";

import { initDb, all, get, run } from "../src/db/index.js";
import * as configRepo from "../src/db/config.repo.js";
import * as profiles from "../src/db/profiles.repo.js";
import * as projects from "../src/db/projects.repo.js";
import * as conversations from "../src/db/conversations.repo.js";
import * as messages from "../src/db/messages.repo.js";
import * as modelSelection from "../src/db/model-selection.repo.js";
import * as providers from "../src/db/providers.repo.js";
import * as mcp from "../src/db/mcp.repo.js";

let seq = 0;
const unique = p => `${p}-${process.pid}-${++seq}`;

test("initDb: schema, pragmas, seed rows and idempotency", async () => {
    await initDb();
    const again = await initDb();
    assert.ok(again, "second initDb resolves");

    const tables = (await all("SELECT name FROM sqlite_master WHERE type='table'")).map(r => r.name);
    for (const t of ["profiles", "projects", "conversations", "messages", "mcp_servers_meta",
        "custom_mcp_servers", "mcp_tools", "conversation_tools", "tool_permissions", "auth_tokens", "config",
        "providers", "provider_models", "selected_models"]) {
        assert.ok(tables.includes(t), `table ${t} exists`);
    }
    assert.ok(tables.includes("sqlite_sequence") === false || true);

    assert.equal((await get("PRAGMA foreign_keys")).foreign_keys, 1);
    assert.equal((await get("PRAGMA journal_mode")).journal_mode, "wal");

    const config = await get("SELECT * FROM config WHERE id = 1");
    assert.equal(config.base_url, "https://api.mistral.ai");
    // The seed row is inserted before the backfill UPDATEs, so a fresh DB has
    // the default env-var NAMES (never the keys themselves).
    assert.equal(config.tavily_api_key_env, "TAVILY_API_KEY");
    assert.equal(config.exa_api_key_env, "EXA_API_KEY");
    assert.equal(config.you_api_key_env, "YOU_API_KEY");
    assert.equal(config.api_key, undefined, "legacy plaintext key column is gone");
    assert.ok(await get("SELECT 1 FROM profiles WHERE id = 1 AND name = 'Mr Daniel'"));
});

test("foreign keys cascade and constrain; CHECK constraints reject bad values", async () => {
    await initDb();
    const profileId = await profiles.createProfile(unique("p"), "prompt");
    const projectId = await projects.createProject(unique("proj"), unique("/tmp/proj"));
    const convId = await conversations.createConversation(profileId, projectId);
    await messages.saveMessage(convId, "user", "hi", 0, 0);

    assert.ok(await get("SELECT 1 FROM messages WHERE conversation_id = ?", [convId]));
    await conversations.deleteConversation(convId);
    assert.equal(await get("SELECT 1 FROM messages WHERE conversation_id = ?", [convId]), undefined,
        "messages cascade on conversation delete");

    await assert.rejects(
        run("INSERT INTO messages (conversation_id, role, content) VALUES (?, 'bad', 'x')", [convId]),
        /CHECK constraint/
    );
    await assert.rejects(
        run("INSERT INTO auth_tokens (token, kind, created_at, expires_at) VALUES (?, 'bad', 0, 0)", [unique("t")]),
        /CHECK constraint/
    );

    // SET NULL on profile/project delete
    const conv2 = await conversations.createConversation(profileId, projectId);
    await profiles.deleteProfile(profileId);
    await projects.deleteProject(projectId);
    const row = await get("SELECT profile_id, project_id FROM conversations WHERE id = ?", [conv2]);
    assert.equal(row.profile_id, null);
    assert.equal(row.project_id, null);
    await conversations.deleteConversation(conv2);
});

test("config.repo: env-name storage, port stringification, indexedWith", async () => {
    await initDb();
    await configRepo.updateConfig("https://x.example/v1/", 5, { tavily: "  MY_TAVILY  ", exa: "", you: null });
    const c = await configRepo.getConfig();
    assert.equal(c.base_url, "https://x.example/v1/");
    assert.equal(c.rate_limit, 5);
    assert.equal(c.tavily_api_key_env, "MY_TAVILY");
    assert.equal(c.exa_api_key_env, "EXA_API_KEY", "blank falls back to default");
    assert.equal(c.you_api_key_env, "YOU_API_KEY");

    await configRepo.updateEmbeddingConfig({
        mode: "external", model: "m", providerId: 1, port: 9999, dims: 768
    });
    const e = await configRepo.getEmbeddingConfig();
    assert.equal(e.embedding_mode, "external");
    assert.equal(e.embedding_port, "9999", "port stored as TEXT");
    assert.equal(e.embedding_dims, 768);

    await configRepo.setIndexedWithModel("model-v2", 1536);
    const e2 = await configRepo.getEmbeddingConfig();
    assert.equal(e2.indexed_with_model, "model-v2");
    assert.equal(e2.indexed_with_dims, 1536);
});

test("profiles/projects/conversations: CRUD, ordering, trimming and sticky tools", async () => {
    await initDb();
    const profileId = await profiles.createProfile(unique("profile"), "sys");
    assert.ok((await profiles.getProfile(profileId)).system_prompt === "sys");
    await profiles.updateProfile(profileId, unique("profile2"), "new sys");
    assert.ok((await profiles.getProfiles()).some(p => p.id === profileId && p.name.startsWith("profile2")));

    const pathValue = unique("/tmp/path");
    const projectId = await projects.createProject(unique("  proj  "), `  ${pathValue}  `);
    const project = await projects.getProject(projectId);
    assert.equal(project.name.startsWith("proj"), true);
    assert.equal(project.path, pathValue, "path is trimmed");

    const convId = await conversations.createConversation(null, projectId);
    assert.equal((await conversations.getConversation(convId)).profile_id, null, "falsy profileId → NULL");
    await conversations.updateConversationTitle(convId, "   My Title   ");
    assert.equal((await conversations.getConversation(convId)).title, "My Title");

    await conversations.addStickyToolNames(convId, ["z_tool", "a_tool", "z_tool"]);
    assert.deepEqual(await conversations.getStickyToolNames(convId), ["a_tool", "z_tool"]);
    await conversations.addStickyToolNames(convId, []);
    assert.equal((await conversations.getStickyToolNames(convId)).length, 2);

    const chats = await projects.getProjectChats(projectId);
    assert.ok(chats.some(c => c.id === convId));

    await projects.updateProject(projectId, { instructions: "   " });
    assert.equal((await projects.getProject(projectId)).instructions, null, "blank instructions cleared");

    await conversations.deleteConversation(convId);
    await projects.deleteProject(projectId);
    await profiles.deleteProfile(profileId);
});

test("model-selection: priority, coercion and multi flag", async () => {
    await initDb();
    await run("UPDATE config SET model_multi = 1 WHERE id = 1");
    await modelSelection.setModelSelection(true, [
        { model_id: "m-b", req_per_min: "12", context_length: "4096", provider_id: null },
        { model_id: "m-a", req_per_min: 0, context_length: null },
        { model_id: null }
    ]);
    const selection = await modelSelection.getModelSelection();
    assert.equal(selection.multi, true);
    assert.deepEqual(selection.models.map(m => m.model_id), ["m-b", "m-a"]);
    assert.equal(selection.models[0].req_per_min, 12);
    assert.equal(selection.models[0].context_length, 4096);
    assert.equal(selection.models[1].context_length, null);
    assert.equal(selection.models.length, 2, "null model_id skipped");
});

test("providers.repo: model sync and env-var key resolution", async () => {
    await initDb();
    const envName = unique("ENV");
    process.env[envName] = "secret-key";
    try {
        const id = await providers.createProvider(unique("provider"), "https://p.example", envName);
        await providers.setProviderModels(id, [
            { model_id: "x", enabled: true, context_length: 8192 },
            { model_id: "y", enabled: true }
        ]);
        assert.deepEqual(await providers.getEnabledModelsForProvider(id), ["x", "y"]);
        assert.equal(await providers.getProviderApiKey(id), "secret-key");

        // Re-submitting only x disables y but keeps its row and context_length.
        await providers.setProviderModels(id, [{ model_id: "x", enabled: true }]);
        assert.deepEqual(await providers.getEnabledModelsForProvider(id), ["x"]);
        const p = await providers.getProvider(id);
        assert.equal(p.models.find(m => m.model_id === "y").enabled, 0);
        assert.equal(p.models.find(m => m.model_id === "x").context_length, 8192);

        delete process.env[envName];
        assert.equal(await providers.getProviderApiKey(id), null);
        await providers.deleteProvider(id);
        assert.equal(await providers.getProviderApiKey(id), null, "missing provider → null");
        assert.equal((await all("SELECT 1 FROM provider_models WHERE provider_id = ?", [id])).length, 0,
            "provider_models cascade");
    } finally {
        delete process.env[envName];
    }
});

test("messages.repo: save/round-trip tool_calls and bump updated_at", async () => {
    await initDb();
    const convId = await conversations.createConversation(null, null);
    const before = (await conversations.getConversation(convId)).updated_at;
    await new Promise(r => setTimeout(r, 1100));

    const toolCalls = [{ id: "tc1", function: { name: "f", arguments: "{}" } }];
    await messages.saveMessage(convId, "assistant", "done", 10, 20, { tool_calls: toolCalls });
    const rows = await messages.getMessages(convId);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].tool_calls, toolCalls);
    assert.equal(rows[0].prompt_tokens, 10);
    assert.ok((await conversations.getConversation(convId)).updated_at > before);
    await conversations.deleteConversation(convId);
});

test("mcp.repo: meta upserts, tool index round-trip and getTopTools ranking", async () => {
    await initDb();
    const server = unique("srv");
    await mcp.updateMcpServerMeta(server, "hash1");
    await mcp.setMcpServerEnabled(server, true);
    await mcp.updateMcpServerEnv(server, "FOO, BAR");
    assert.equal((await mcp.getMcpServerMeta(server)).shasum, "hash1");
    assert.equal((await mcp.getMcpServerMeta(server)).allowed_env, "FOO, BAR");
    assert.ok((await mcp.getEnabledMcpServers()).includes(server));

    await mcp.ensureMcpServerEnabled(server); // must not override enabled=1
    await mcp.setMcpServerEnabled(server, false);
    await mcp.ensureMcpServerEnabled(server); // must not re-enable
    assert.equal((await mcp.getMcpServerMeta(server)).enabled, 0);
    await mcp.setMcpServerEnabled(server, true);

    await mcp.saveMcpTool(server, "best", "best tool", { type: "object" }, [1, 0]);
    await mcp.saveMcpTool(server, "worst", "worst tool", { type: "object" }, [0, 1]);
    await mcp.saveMcpTool(server, "other", "other", { type: "object" }, [99, 0, 0]); // stale dims

    const tools = await mcp.getMcpToolsForServer(server);
    assert.deepEqual(tools.map(t => t.name).sort(), ["best", "other", "worst"]);

    const ranked = await mcp.getTopTools([1, 0], [server], 5);
    assert.equal(ranked[0].function.name, server + "__best");
    assert.equal(ranked.length, 1, "0.60 threshold filters the orthogonal tool and stale dims");

    const customId = unique("custom");
    await mcp.addCustomMcpServer({ id: customId, name: "c", type: "stdio", command: "node", args: "[]", authEnv: null });
    await mcp.updateMcpServerMeta(customId, "h");
    await mcp.saveMcpTool(customId, "t", "d", {}, [1, 0]);
    await mcp.deleteCustomMcpServer(customId);
    assert.equal((await mcp.getCustomMcpServers()).some(c => c.id === customId), false);
    assert.equal((await mcp.getMcpServerMeta(customId)), undefined);
    assert.equal((await all("SELECT 1 FROM mcp_tools WHERE server_name = ?", [customId])).length, 0);

    await mcp.clearMcpTools(server);
    assert.equal((await mcp.getMcpToolsForServer(server)).length, 0);
});
