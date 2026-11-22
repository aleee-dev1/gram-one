import test from "node:test";
import assert from "node:assert/strict";

import { initDb, all, run, USAGE_METRICS } from "../src/db/index.js";
import * as repo from "../src/db/usage.repo.js";
import {
    startUsageCollector, getUsageSettings, updateUsageSettings,
    recordLlm, recordToolCall, getUsageOverview, getUsageFilters,
    clearUsageHistory, isEnabled
} from "../src/services/usage.service.js";

let ready = false;
async function setup() {
    if (!ready) {
        await initDb();
        await startUsageCollector();
        ready = true;
    }
}

test("usage: all collectors are enabled on a fresh database", async () => {
    await setup();
    const settings = await getUsageSettings();
    assert.equal(settings.master, true);
    for (const metric of USAGE_METRICS) {
        assert.equal(settings.metrics[metric], true, metric);
    }
    assert.ok(settings.retentionDays >= 1);
});

test("usage: toggles persist and gate recording without deleting history", async () => {
    await setup();
    let settings = await updateUsageSettings({ metrics: { llm_tokens: false } });
    assert.equal(settings.metrics.llm_tokens, false);
    assert.equal(isEnabled("llm_tokens"), false);
    assert.equal(isEnabled("tools"), true);

    const before = await repo.getTokenSeries({ kind: "llm", from: 0, to: Math.floor(Date.now() / 1000) + 10 });
    await recordLlm({ model: "should-not-appear", prompt: 99 });
    const after = await repo.getTokenSeries({ kind: "llm", from: 0, to: Math.floor(Date.now() / 1000) + 10 });
    assert.deepEqual(after, before);

    settings = await updateUsageSettings({ metrics: { llm_tokens: true } });
    assert.equal(settings.metrics.llm_tokens, true);
    await recordLlm({ model: "now-recorded", prompt: 7 });
    const rows = await repo.getTokenSeries({ kind: "llm", from: 0, to: Math.floor(Date.now() / 1000) + 10 });
    assert.ok(rows.some(r => r.prompt_tokens === 7));
});

test("usage: token series and breakdown respect provider/model filters", async () => {
    await setup();
    const to = Math.floor(Date.now() / 1000) + 10;
    const before = await repo.getTokenSeries({ kind: "llm", from: 0, to }, "month");
    const beforeTotal = before.reduce((s, r) => s + r.total_tokens, 0);
    await repo.recordToken({ kind: "llm", provider: "Alpha", model: "a-1", prompt: 10, completion: 5, cached: 2 });
    await repo.recordToken({ kind: "llm", provider: "Beta", model: "b-1", prompt: 20, completion: 4 });
    await repo.recordToken({ kind: "embedding", provider: "selfhost", model: "nomic", total: 12 });

    const all = await repo.getTokenSeries({ kind: "llm", from: 0, to }, "month");
    assert.equal(all.reduce((s, r) => s + r.total_tokens, 0) - beforeTotal, 39);

    const alpha = await repo.getTokenSeries({ kind: "llm", provider: "Alpha", model: "all", from: 0, to: Math.floor(Date.now() / 1000) + 10 }, "month");
    assert.equal(alpha.reduce((s, r) => s + r.prompt_tokens, 0), 10);

    const oneModel = await repo.getTokenSeries({ kind: "llm", provider: "all", model: "b-1", from: 0, to: Math.floor(Date.now() / 1000) + 10 }, "month");
    assert.equal(oneModel.reduce((s, r) => s + r.prompt_tokens, 0), 20);

    const breakdown = await repo.getTokenBreakdown({ kind: "embedding", from: 0, to: Math.floor(Date.now() / 1000) + 10 });
    assert.equal(breakdown.length, 1);
    assert.equal(breakdown[0].provider, "selfhost");
});

test("usage: tool calls record success, denial and server/tool identity", async () => {
    await setup();
    await repo.recordToolCall({ server: "native", tool: "read_file", success: true, durationMs: 10 });
    await repo.recordToolCall({ server: "sysinfo-mcp", tool: "system_info", success: false, denied: true });

    const to = Math.floor(Date.now() / 1000) + 10;
    const series = await repo.getToolSeries({ server: "all", tool: "all", from: 0, to }, "month");
    const total = series.reduce((s, r) => s + r.calls, 0);
    assert.equal(total, 2);

    const breakdown = await repo.getToolBreakdown({ server: "all", tool: "all", from: 0, to });
    const sysinfo = breakdown.find(r => r.server === "sysinfo-mcp");
    assert.ok(sysinfo);
    assert.equal(sysinfo.denied, 1);

    const options = await repo.getToolOptions();
    assert.ok(options.some(o => o.server === "native" && o.tool === "read_file"));
});

test("usage: uptime sessions open, heartbeat and close cleanly", async () => {
    await setup();
    const before = await repo.listSessions(100);
    const id = await repo.openSession();
    await repo.closeSession(id, false);
    const after = await repo.listSessions(100);
    assert.equal(after.length, before.length + 1);
    const current = after.find(s => s.id === id);
    assert.ok(current.ended_at);
    assert.equal(current.clean, 0);

    // A stale open row (crash) is closed at its last seen timestamp on reboot.
    const staleId = await repo.openSession();
    await run("UPDATE uptime_sessions SET last_seen = ? WHERE id = ?", [Math.floor(Date.now() / 1000) - 3600, staleId]);
    const rebootId = await repo.openSession();
    const stale = (await repo.listSessions(100)).find(s => s.id === staleId);
    assert.ok(stale.ended_at);
    assert.equal(stale.clean, 0);
    assert.equal(stale.ended_at, stale.last_seen);
    await repo.closeSession(rebootId, true);
});

test("usage: stale sessions are not closed on a quick restart", async () => {
    await setup();
    const id = await repo.openSession();
    await repo.heartbeatSession(id);
    const other = await repo.openSession();
    const stillOpen = (await repo.listSessions(100)).find(s => s.id === id);
    assert.equal(stillOpen.ended_at, null);
    await repo.closeSession(id, true);
    await repo.closeSession(other, true);
});

test("usage: uptime toggle closes and reopens the active session", async () => {
    await setup();
    const openCount = async () => (await repo.listSessions(100)).filter(s => s.ended_at == null).length;
    assert.equal(await openCount(), 1);

    await updateUsageSettings({ metrics: { uptime: false } });
    assert.equal(await openCount(), 0);

    await updateUsageSettings({ metrics: { uptime: true } });
    assert.equal(await openCount(), 1);
});

test("usage: overview returns every card and filters are populated", async () => {
    await setup();
    const overview = await getUsageOverview({ range: "all" });
    assert.deepEqual(Object.keys(overview.cards).sort(), [
        "activity", "app_status", "embedding_tokens", "llm_tokens",
        "storage", "tools", "uptime"
    ]);
    assert.ok(Array.isArray(overview.cards.app_status.components));
    assert.ok(overview.cards.app_status.components.some(c => c.id === "server"));
    assert.ok(overview.cards.app_status.components.some(c => c.id === "native"));
    assert.ok(Array.isArray(overview.cards.uptime.sessions));
    assert.ok(overview.cards.storage.files >= 0);
    assert.ok(overview.cards.storage.folders >= 0);
    assert.ok(overview.cards.storage.sizes["storage.node_modules"] > 0);

    const filters = await getUsageFilters();
    assert.ok(filters.tools.some(t => t.server === "native" && t.tools.includes("read_file")));
});

test("usage: custom ranges resolve from/to and clear removes history", async () => {
    await setup();
    const custom = await getUsageOverview({ range: "custom", from: "2020-01-01", to: "2020-01-31" });
    assert.equal(custom.window.bucket, "day"); // 30-day spans are bucketed by day
    assert.ok(custom.window.from > 0);

    await clearUsageHistory();
    const after = await getUsageOverview({ range: "all" });
    assert.equal(after.cards.llm_tokens.totals.calls, 0);
    assert.equal(after.cards.tools.totals.calls, 0);
    assert.equal(after.cards.uptime.sessions.length, 1); // fresh session for this run
    assert.equal((await all("SELECT COUNT(*) AS n FROM uptime_sessions"))[0].n, 1);
});
