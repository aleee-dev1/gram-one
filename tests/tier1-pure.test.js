import test from "node:test";
import assert from "node:assert/strict";

import { collectionNameForDims, cosine } from "../src/db/index.js";
import { stableStringify, l2normalize } from "../src/services/tool-cache.service.js";
import { normalizeBaseUrl, pickContextLength } from "../src/services/provider.service.js";
import { shouldRag } from "../src/services/rag.service.js";
import { TurnTimer } from "../src/services/timing.js";

// ── db/index.js (pure helpers) ────────────────────────────────────────────────

test("collectionNameForDims: default and dimension-scoped names", () => {
    for (const dims of [undefined, null, 0, 1024, ""]) {
        assert.equal(collectionNameForDims(dims), "messages");
    }
    assert.equal(collectionNameForDims(768), "messages_768");
    assert.equal(collectionNameForDims("512"), "messages_512");
});

test("cosine: identical, orthogonal, opposite and known vectors", () => {
    assert.equal(cosine([1, 0], [1, 0]), 1);
    assert.ok(Math.abs(cosine([1, 0], [0, 1])) < 1e-12);
    assert.equal(cosine([1, 0], [-1, 0]), -1);
    assert.ok(Math.abs(cosine([1, 2, 3], [1, 2, 3]) - 1) < 1e-12);
});

// ── tool-cache.service.js ─────────────────────────────────────────────────────

test("stableStringify: recursive key sorting makes byte-identical output", () => {
    assert.equal(stableStringify({ b: 1, a: 2 }), '{"a":2,"b":1}');
    assert.equal(
        stableStringify({ b: [2, { d: 4, c: 3 }], a: 1 }),
        '{"a":1,"b":[2,{"c":3,"d":4}]}'
    );
    assert.equal(
        stableStringify({ z: 1, a: 2 }),
        stableStringify({ a: 2, z: 1 })
    );
    assert.equal(stableStringify([3, 1, 2]), "[3,1,2]");
    assert.equal(stableStringify(null), "null");
});

test("l2normalize: unit length, zero vector, Float32Array output", () => {
    const out = l2normalize([3, 4]);
    assert.ok(out instanceof Float32Array);
    assert.ok(Math.abs(out[0] - 0.6) < 1e-6);
    assert.ok(Math.abs(out[1] - 0.8) < 1e-6);
    assert.ok(Math.abs(l2normalize([0, 0])[0]) < 1e-12);
    const len = Math.hypot(...l2normalize([1, 2, 3]));
    assert.ok(Math.abs(len - 1) < 1e-6);
});

// ── provider.service.js ───────────────────────────────────────────────────────

test("normalizeBaseUrl: trims, strips trailing slashes and /v1, rejects invalid", () => {
    assert.equal(normalizeBaseUrl(" https://example.com/v1/// "), "https://example.com");
    assert.equal(normalizeBaseUrl("https://example.com/"), "https://example.com");
    assert.equal(normalizeBaseUrl("https://example.com/v2"), "https://example.com/v2");
    assert.throws(() => normalizeBaseUrl("not a url"));
});

test("pickContextLength: field precedence and null default", () => {
    assert.equal(pickContextLength({ context_length: 100, context_window: 200 }), 100);
    assert.equal(pickContextLength({ context_window: 200 }), 200);
    assert.equal(pickContextLength({ max_model_len: 4096 }), 4096);
    assert.equal(pickContextLength({ max_input_tokens: 8192 }), 8192);
    assert.equal(pickContextLength({ context_length_tokens: 32768 }), 32768);
    assert.equal(pickContextLength({}), null);
    assert.equal(pickContextLength(null), null);
    assert.equal(pickContextLength({ context_length: 0 }), 0);
});

// ── rag.service.js ────────────────────────────────────────────────────────────

test("shouldRag: empty, short and trivial messages skip retrieval", () => {
    assert.equal(shouldRag([], ""), false);
    assert.equal(shouldRag([], "   "), false);
    assert.equal(shouldRag([], "ok"), false);
    assert.equal(shouldRag([], "Continue."), false);
    assert.equal(shouldRag([], "a b"), false); // < 3 words
});

test("shouldRag: uses ~4 chars/token estimate against RAG_MIN_TOKENS", () => {
    const question = "what is the plan here";
    assert.equal(shouldRag([], question), false); // no history
    assert.equal(shouldRag([{ content: "x".repeat(23996) }], question), false); // 5999 tokens
    assert.equal(shouldRag([{ content: "x".repeat(24000) }], question), true); // 6000 tokens
    assert.equal(shouldRag([{ content: null }, { content: "y".repeat(24000) }], question), true);
});

// ── timing.js ─────────────────────────────────────────────────────────────────

test("TurnTimer: set rounds to 2dp, end-without-start is a no-op", () => {
    const timer = new TurnTimer();
    timer.set("rag", 1.23456);
    assert.equal(timer.spans.rag, 1.23);
    timer.end("never-started");
    assert.equal(timer.spans["never-started"], undefined);
});

test("TurnTimer: summary includes total_pre_model default and total", () => {
    const timer = new TurnTimer();
    const summary = timer.summary();
    assert.equal(summary.total_pre_model, null);
    assert.equal(typeof summary.total, "number");
    assert.ok(summary.total >= 0);

    timer.set("total_pre_model", 5);
    assert.equal(timer.summary().total_pre_model, 5);
});
