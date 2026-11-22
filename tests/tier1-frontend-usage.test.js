import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const reply = data => ({
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    json: async () => data,
    text: async () => JSON.stringify(data)
});

function fixtures() {
    const settings = {
        master: true,
        metrics: {
            master: true, uptime: true, llm_tokens: true, embedding_tokens: true,
            activity: true, tools: true, storage: true, app_status: true
        },
        retentionDays: 90
    };
    const filters = {
        llm: [{ name: "Provider A", models: ["model-1"] }],
        embedding: [{ name: "selfhost", models: ["nomic"] }],
        tools: [{ server: "native", tools: ["read_file"] }, { server: "mcp-x", tools: [] }]
    };
    const totals = { calls: 2, prompt_tokens: 20, completion_tokens: 10, cached_tokens: 5, total_tokens: 30 };
    const overview = {
        window: { range: "all", from: 0, to: 1, bucket: "month" },
        cards: {
            uptime: { current: null, sessions: [], series: [], totals: { sessions: 1, totalSeconds: 60, avgSeconds: 60, clean: 1, crashes: 0 } },
            llm_tokens: { series: [], breakdown: [], options: [], totals },
            embedding_tokens: { series: [], breakdown: [], options: [], totals },
            activity: { summary: { messages: 3, byRole: {}, conversations: 1, agentRuns: 1, byStatus: {} }, series: { messages: [], conversations: [], runs: [] } },
            tools: { series: [], breakdown: [], options: [], totals: { calls: 2, succeeded: 1, failed: 1, denied: 0 } },
            storage: { sizes: { "storage.node_modules": 1024, "storage.total": 2048 }, files: 12, folders: 4, series: [] },
            app_status: { components: [{ id: "server", name: "Web server", type: "core", running: true, pid: 1, detail: "Node.js" }], series: [] }
        }
    };
    return { settings, filters, overview };
}

test("usage view: renders every card, filters, charts and toggles", async () => {
    const html = fs.readFileSync(path.join(root, "public/index/index.html"), "utf8");
    const dom = new JSDOM(html, { url: "http://localhost/", runScripts: "outside-only" });
    const win = dom.window;
    global.window = win;
    global.document = win.document;
    global.HTMLElement = win.HTMLElement;

    const data = fixtures();
    const calls = [];
    global.fetch = async (url, options = {}) => {
        const target = String(url);
        const method = options.method || "GET";
        const body = options.body ? JSON.parse(options.body) : null;
        calls.push({ target, method, body });
        if (target.includes("/api/usage/settings") && method === "PUT") return reply(data.settings);
        if (target.includes("/api/usage/settings")) return reply(data.settings);
        if (target.includes("/api/usage/filters")) return reply(data.filters);
        if (target.includes("/api/usage/overview")) return reply(data.overview);
        if (target.includes("/api/usage") && method === "DELETE") return reply({ success: true });
        return reply([]);
    };
    // Keep the polling timer from holding the test process open.
    global.setInterval = () => 0;

    const { loadUsage } = await import("../public/js/settings/usage.js");
    await loadUsage();

    const doc = win.document;
    const cards = [...doc.querySelectorAll(".usage-card")];
    assert.deepEqual(cards.map(c => c.dataset.card).sort(), [
        "activity", "app_status", "embedding_tokens", "llm_tokens",
        "storage", "tools", "uptime"
    ]);
    assert.equal(doc.getElementById("usage-master-toggle").checked, true);
    assert.ok(doc.querySelector('[data-usage-filter="llm-provider"]'));
    assert.ok(doc.querySelector('[data-usage-filter="emb-model"]'));
    assert.ok(doc.querySelector('[data-usage-filter="tool-server"]'));
    assert.match(doc.getElementById("usage-grid").innerHTML, /usage-svg|usage-chart-empty/);
    assert.match(doc.getElementById("usage-live-bar").textContent, /components online/);

    // Per-card toggle writes only that metric.
    const cardToggle = doc.querySelector('.usage-card-toggle-input[data-metric="tools"]');
    cardToggle.checked = false;
    cardToggle.dispatchEvent(new win.Event("change", { bubbles: true }));
    await new Promise(r => setImmediate(r));
    const toggleWrite = calls.find(c => c.method === "PUT");
    assert.deepEqual(toggleWrite.body, { metrics: { tools: false } });

    // Changing a filter re-queries the overview with that filter applied.
    const provider = doc.querySelector('[data-usage-filter="llm-provider"]');
    provider.value = "Provider A";
    provider.dispatchEvent(new win.Event("change", { bubbles: true }));
    await new Promise(r => setImmediate(r));
    const overviewCall = calls.filter(c => c.target.includes("/api/usage/overview")).at(-1);
    assert.match(overviewCall.target, /provider=Provider\+A/);
    assert.match(overviewCall.target, /embeddingProvider=all/);

    // Master switch writes the master flag.
    const master = doc.getElementById("usage-master-toggle");
    master.checked = false;
    master.dispatchEvent(new win.Event("change", { bubbles: true }));
    await new Promise(r => setImmediate(r));
    assert.ok(calls.some(c => c.method === "PUT" && c.body.master === false));
});
