import test from "node:test";
import assert from "node:assert/strict";
import esmock from "esmock";

import { fakeResponse, guardEnv, collect } from "./helpers.js";

const WEB_DEFAULTS = { tavily: "TAVILY_API_KEY", exa: "EXA_API_KEY", you: "YOU_API_KEY" };

async function loadWeb(configValue = null) {
    return esmock("../src/helpers/web-helper.js", {
        "../src/db/config.repo.js": {
            getConfig: async () => configValue,
            WEB_KEY_ENV_DEFAULTS: WEB_DEFAULTS
        }
    });
}

function stubFetch(handler) {
    const previous = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, opts) => { calls.push({ url, opts }); return handler(url, opts); };
    return { calls, restore: () => { globalThis.fetch = previous; } };
}

// ── web-helper: fallback chain ────────────────────────────────────────────────

test("searchKeywords: no keys anywhere produces one reason per provider", async () => {
    const restore = guardEnv(["TAVILY_API_KEY", "EXA_API_KEY", "YOU_API_KEY"]);
    try {
        delete process.env.TAVILY_API_KEY;
        delete process.env.EXA_API_KEY;
        delete process.env.YOU_API_KEY;
        const { searchKeywords } = await loadWeb();
        await assert.rejects(searchKeywords("hello"), /tavily: TAVILY_API_KEY not set.*exa: EXA_API_KEY not set.*you: YOU_API_KEY not set/);
    } finally { restore(); }
});

test("searchKeywords: Tavily empty result falls through to Exa and normalizes", async () => {
    const restore = guardEnv(["TAVILY_API_KEY", "EXA_API_KEY", "YOU_API_KEY"]);
    const f = stubFetch(url => {
        if (url.includes("tavily")) return fakeResponse({ results: [] });
        if (url.includes("exa")) return fakeResponse({ results: [
            { title: "T", url: "https://t", highlights: ["h1", "h2"] }
        ] });
        throw new Error("unexpected provider");
    });
    try {
        process.env.TAVILY_API_KEY = "t";
        process.env.EXA_API_KEY = "e";
        delete process.env.YOU_API_KEY;
        const { searchKeywords } = await loadWeb();
        const result = await searchKeywords("hello", 5);
        assert.equal(result.source, "exa");
        assert.deepEqual(result.results, [{ title: "T", url: "https://t", snippet: "h1 ... h2" }]);
        assert.equal(f.calls.length, 2);
    } finally { f.restore(); restore(); }
});

test("searchKeywords: provider throwing is recorded and the chain continues", async () => {
    const restore = guardEnv(["TAVILY_API_KEY", "EXA_API_KEY", "YOU_API_KEY"]);
    const f = stubFetch(url => {
        if (url.includes("tavily")) return fakeResponse("rate limited", 429);
        return fakeResponse({ hits: [{ title: "Y", url: "https://y", snippets: ["s"] }] });
    });
    try {
        process.env.TAVILY_API_KEY = "t";
        delete process.env.EXA_API_KEY;
        process.env.YOU_API_KEY = "y";
        const { searchKeywords } = await loadWeb();
        const result = await searchKeywords("hello");
        assert.equal(result.source, "you");
        assert.deepEqual(result.results, [{ title: "Y", url: "https://y", snippet: "s" }]);
    } finally { f.restore(); restore(); }
});

test("searchKeywords: empty query rejected before any network call", async () => {
    const { searchKeywords } = await loadWeb();
    await assert.rejects(searchKeywords("   "), /Empty search query/);
});

// ── web-helper: scrape ────────────────────────────────────────────────────────

test("scrape: validates URL and protocol before touching the network", async () => {
    const { scrape } = await loadWeb();
    await assert.rejects(scrape(""), /Missing URL/);
    await assert.rejects(scrape("not a url"), /Invalid URL/);
    await assert.rejects(scrape("file:///etc/passwd"), /Only http\(s\)/);
});

test("scrape: missing key, failed_results and truncation", async () => {
    const restore = guardEnv(["TAVILY_API_KEY", "EXA_API_KEY", "YOU_API_KEY"]);
    try {
        delete process.env.TAVILY_API_KEY;
        const { scrape } = await loadWeb();
        await assert.rejects(scrape("https://example.com"), /TAVILY_API_KEY not set/);

        process.env.TAVILY_API_KEY = "k";
        let f = stubFetch(() => fakeResponse({ results: [], failed_results: [{ error: "blocked" }] }));
        await assert.rejects(scrape("https://example.com"), /blocked/);
        f.restore();

        f = stubFetch(() => fakeResponse({ results: [{ url: "https://example.com", raw_content: "x".repeat(100) }] }));
        const result = await scrape("https://example.com", { query: "  what  ", maxLength: 20 });
        assert.equal(result.url, "https://example.com");
        assert.equal(result.query, "what");
        assert.equal(result.content.length, 20 + " ... [truncated, 100 chars total]".length);
        assert.match(result.content, /truncated, 100 chars total/);
        const body = JSON.parse(f.calls[0].opts.body);
        assert.equal(body.query, "what");
        assert.equal(body.chunks_per_source, 3);
        f.restore();
    } finally { restore(); }
});

// ── ai/chat: streamChat ───────────────────────────────────────────────────────

function sseReader(chunks) {
    let i = 0;
    const state = { cancelled: false };
    return {
        state,
        read: async () => {
            if (i >= chunks.length) return { done: true };
            return { done: false, value: new TextEncoder().encode(chunks[i++]) };
        },
        cancel: async () => { state.cancelled = true; }
    };
}

async function loadChat({ candidates, rateLimit = 0, fetchImpl }) {
    const calls = { fetch: [], getConfig: 0 };
    const previous = globalThis.fetch;
    globalThis.fetch = async (...args) => { calls.fetch.push(args); return fetchImpl(...args); };

    const mod = await esmock("../src/ai/chat.js", {
        "../src/db/config.repo.js": {
            getConfig: async () => { calls.getConfig++; return { rate_limit: rateLimit }; }
        },
        "../src/db/model-selection.repo.js": {
            getModelSelection: async () => ({
                multi: candidates.length > 1,
                models: candidates.map((c, i) => ({
                    model_id: c.model, provider_id: i + 1, req_per_min: 0, context_length: null
                }))
            })
        },
        "../src/db/providers.repo.js": {
            getProviders: async () => candidates.map((c, i) => ({
                id: i + 1,
                base_url: c.baseUrl || "https://p.example/v1///"
            })),
            getProvider: async id => ({ id, base_url: candidates[id - 1]?.baseUrl || "https://p.example/v1///" }),
            getEnabledModelsForProvider: async () => candidates.map(c => c.model),
            getProviderApiKey: async () => "key"
        },
        "../src/logger.js": { ok() {}, info() {}, warn() {}, error() {}, detail() {} },
        "../src/ai/http-agent.js": { keepAliveAgent: {} }
    });
    return { ...mod, calls, restoreFetch: () => { globalThis.fetch = previous; } };
}

const sse = (...events) => events.map(e => "data: " + JSON.stringify(e) + "\n\n");

test("streamChat: system prompt first, input untouched, body/tools/base URL", async () => {
    const reader = sseReader(sse(
        { choices: [{ delta: { content: "hi" } }] },
        { usage: { prompt_tokens: 1, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 3 } } },
        "[DONE]"
    ));
    const { streamChat, calls, restoreFetch } = await loadChat({
        candidates: [{ model: "m1" }],
        fetchImpl: async () => ({ ok: true, status: 200, body: { getReader: () => reader } })
    });
    try {
        const messages = [{ role: "user", content: "hello" }];
        const tools = [{ type: "function", function: { name: "f" } }];
        const events = await collect(streamChat(messages, "m1", "SYSTEM", tools));

        assert.deepEqual(messages, [{ role: "user", content: "hello" }], "caller array not mutated");
        const body = JSON.parse(calls.fetch[0][1].body);
        assert.deepEqual(body.messages[0], { role: "system", content: "SYSTEM" });
        assert.equal(body.model, "m1");
        assert.equal(body.stream, true);
        assert.deepEqual(body.stream_options, { include_usage: true },
            "streaming usage is requested so token usage can be recorded");
        assert.deepEqual(body.tools, tools);
        assert.equal(calls.fetch[0][0], "https://p.example/v1/chat/completions",
            "trailing slashes and /v1 stripped before appending /v1");

        assert.deepEqual(events, [
            { type: "delta", content: "hi" },
            { type: "usage", prompt_tokens: 1, completion_tokens: 2, cached_tokens: 3 }
        ]);
    } finally { restoreFetch(); }
});

test("streamChat: partial lines, malformed JSON, tool_calls and [DONE]", async () => {
    const first = 'data: ' + JSON.stringify({ choices: [{ delta: { content: "a" } }] }) + "\n\ndata: {bad json}\n\n";
    const second = 'dat' + 'a: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "x" }] } }] }) + "\n\ndata: [DONE]\n\n";
    const reader = sseReader([first, second]);
    const { streamChat, restoreFetch } = await loadChat({
        candidates: [{ model: "m1" }],
        fetchImpl: async () => ({ ok: true, status: 200, body: { getReader: () => reader } })
    });
    try {
        const events = await collect(streamChat([], "m1", null));
        assert.deepEqual(events, [
            { type: "delta", content: "a" },
            { type: "tool_calls", tool_calls: [{ index: 0, id: "x" }] }
        ]);
    } finally { restoreFetch(); }
});

test("streamChat: providers rejecting stream_options are retried without it", async () => {
    const reader = sseReader(sse({ choices: [{ delta: { content: "ok" } }] }));
    let n = 0;
    const { streamChat, calls, restoreFetch } = await loadChat({
        candidates: [{ model: "m1" }],
        fetchImpl: async () => {
            n++;
            if (n === 1) {
                return {
                    ok: false, status: 400,
                    text: async () => "invalid stream_options",
                    clone: () => ({ text: async () => "invalid stream_options" }),
                    body: { cancel: () => {} }
                };
            }
            return { ok: true, status: 200, body: { getReader: () => reader } };
        }
    });
    try {
        const events = await collect(streamChat([], "m1", null));
        assert.deepEqual(events, [{ type: "delta", content: "ok" }]);
        assert.equal(calls.fetch.length, 2);
        assert.deepEqual(JSON.parse(calls.fetch[0][1].body).stream_options, { include_usage: true });
        assert.equal(JSON.parse(calls.fetch[1][1].body).stream_options, undefined);
    } finally { restoreFetch(); }
});

test("streamChat: 429 falls back to next candidate; final 429 throws", async () => {
    let n = 0;
    const { streamChat, calls, restoreFetch } = await loadChat({
        candidates: [{ model: "m1" }, { model: "m2" }],
        fetchImpl: async () => {
            n++;
            if (n === 1) return { ok: false, status: 429, text: async () => "slow down" };
            const reader = sseReader(sse({ choices: [{ delta: { content: "ok" } }] }));
            return { ok: true, status: 200, body: { getReader: () => reader } };
        }
    });
    try {
        const events = await collect(streamChat([], null, null));
        assert.deepEqual(events, [{ type: "delta", content: "ok" }]);
        assert.equal(calls.fetch.length, 2);
        assert.deepEqual(JSON.parse(calls.fetch[1][1].body).model, "m2");

        const last = await loadChat({
            candidates: [{ model: "m1" }],
            fetchImpl: async () => ({ ok: false, status: 429, text: async () => "slow down" })
        });
        await assert.rejects(collect(last.streamChat([], "m1", null)), /API error 429: slow down/);
        last.restoreFetch();
    } finally { restoreFetch(); }
});

test("streamChat: no configured provider throws a clear error", async () => {
    const { streamChat, restoreFetch } = await loadChat({
        candidates: [],
        fetchImpl: async () => { throw new Error("should not be called"); }
    });
    try {
        await assert.rejects(collect(streamChat([], "ghost", null)), /No provider configured for model: ghost/);
    } finally { restoreFetch(); }
});

test("streamChat: mid-stream abort cancels the reader and ends quietly", async () => {
    const controller = new AbortController();
    const reader = sseReader([]);
    reader.read = async () => {
        controller.abort();
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
    };
    const { streamChat, restoreFetch } = await loadChat({
        candidates: [{ model: "m1" }],
        fetchImpl: async () => ({ ok: true, status: 200, body: { getReader: () => reader } })
    });
    try {
        const events = await collect(streamChat([], "m1", null, null, { signal: controller.signal }));
        assert.deepEqual(events, []);
        assert.equal(reader.state.cancelled, true);
    } finally { restoreFetch(); }
});
