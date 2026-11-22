/** Per-turn latency spans (kept for diagnostics). */

function round(ms) {
    return Math.round(ms * 100) / 100;
}

/**
 * Accumulates named spans (ms) for a single chat turn.
 *
 * Spans recorded by the chat service:
 *   history         — parallel context reads (getMessages/getConversation/tools)
 *   embed           — embedText duration (measured regardless of await point)
 *   rag             — getRelevantMessages duration
 *   rank            — sticky tool ranking duration
 *   save_user       — user-message save duration (runs off the critical path)
 *   prompt_build    — system prompt + in-memory history build
 *   total_pre_model — turn start → just before the provider request
 *   provider_ttft   — provider request sent → first streamed delta
 *
 * Spans may overlap (e.g. save_user runs concurrently with the model stream).
 */
export class TurnTimer {
    constructor() {
        this.t0 = performance.now();
        this.spans = {};
        this.pending = new Map();
    }

    /** Marks the start of a span. */
    start(name) {
        this.pending.set(name, performance.now());
    }

    /** Closes a span started with start(). */
    end(name) {
        const t = this.pending.get(name);
        if (t === undefined) return;
        this.pending.delete(name);
        this.spans[name] = round(performance.now() - t);
    }

    /** Records an already-measured duration (ms). */
    set(name, ms) {
        this.spans[name] = round(ms);
    }

    /** Final snapshot; `total` covers the whole turn up to this call. */
    summary() {
        return { ...this.spans, total_pre_model: this.spans.total_pre_model ?? null, total: round(performance.now() - this.t0) };
    }
}
