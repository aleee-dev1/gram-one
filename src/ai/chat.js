import { getConfig } from "../db/config.repo.js";
import { getModelSelection } from "../db/model-selection.repo.js";
import { getEnabledModelsForProvider, getProvider, getProviderApiKey, getProviders } from "../db/providers.repo.js";
import { log } from "../logger.js";
import { keepAliveAgent } from "./http-agent.js";

const headers = (apiKey) => ({
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`
});

// --- AI Rate Limiting Queue ---
// Token-bucket style limiter (plan §6): when capacity exists a request is
// admitted immediately — no interval polling. When the bucket is empty, a
// single wake-up timer is scheduled for the exact moment the oldest request
// leaves the window, then the queue is re-evaluated.
const RATE_WINDOW = 60_000;

const aiQueue = [];
let isAiQueueProcessing = false;
const requestHistory = [];

function enqueueAiRequest() {
    return new Promise(resolve => {
        aiQueue.push(resolve);
        processAiQueue();
    });
}

async function processAiQueue() {
    if (isAiQueueProcessing) return;
    isAiQueueProcessing = true;

    try {
        while (aiQueue.length > 0) {
            // 0 (or unset) = unlimited.
            let limit = 0;
            try {
                const config = await getConfig();
                limit = parseInt(config.rate_limit) || 0;
            } catch (err) {
                log.error("chat", `error in rate limit processing: ${err.message}`);
            }

            pruneRequestHistory();

            if (limit <= 0 || requestHistory.length < limit) {
                // Capacity exists → admit immediately (token consumed).
                requestHistory.push(Date.now());
                aiQueue.shift()();
                continue;
            }

            // Bucket empty → sleep exactly until the oldest request leaves
            // the window, then re-check (config may have changed meanwhile).
            const waitMs = Math.max(0, requestHistory[0] + RATE_WINDOW - Date.now());
            await new Promise(r => setTimeout(r, waitMs));
        }
    } finally {
        isAiQueueProcessing = false;
    }
}

function pruneRequestHistory() {
    const now = Date.now();
    while (requestHistory.length > 0 && now - requestHistory[0] > RATE_WINDOW) {
        requestHistory.shift();
    }
}

async function findProviderForModel(modelId) {
    const providers = await getProviders();
    for (const provider of providers) {
        const enabledModels = await getEnabledModelsForProvider(provider.id);
        if (enabledModels.includes(modelId)) {
            const apiKey = await getProviderApiKey(provider.id);
            if (apiKey) {
                return { ...provider, apiKey };
            }
        }
    }
    return null;
}

// --- Per-model req/min admission (Models popup) ---
// Sliding 60s window per model id; 0 req/min = unlimited.
const MODEL_RATE_WINDOW = 60_000;
const modelUseHistory = new Map(); // model_id -> [timestamps]

function modelAdmissionWaitMs(modelId, reqPerMin) {
    if (!reqPerMin || reqPerMin <= 0) return 0;
    const now = Date.now();
    const hist = (modelUseHistory.get(modelId) || []).filter(t => now - t < MODEL_RATE_WINDOW);
    modelUseHistory.set(modelId, hist);
    return hist.length >= reqPerMin ? Math.max(0, hist[0] + MODEL_RATE_WINDOW - now) : 0;
}

function recordModelUse(modelId) {
    const hist = modelUseHistory.get(modelId) || [];
    hist.push(Date.now());
    modelUseHistory.set(modelId, hist);
}

// A provider 429 means that model is temporarily unavailable. Put it in a
// short cooldown so the next turn does not immediately try it again while it
// is still rejecting requests. It is only skipped when another candidate is
// available — a single-model setup must never be blocked by its own cooldown.
const MODEL_COOLDOWN_MS = 60_000;
const modelCooldowns = new Map(); // model_id -> retry-after timestamp

export function markModelRateLimited(modelId) {
    modelCooldowns.set(modelId, Date.now() + MODEL_COOLDOWN_MS);
}

export function isModelCoolingDown(modelId) {
    const until = modelCooldowns.get(modelId) || 0;
    if (until <= Date.now()) {
        modelCooldowns.delete(modelId);
        return false;
    }
    return true;
}

async function providerForSelection(entry) {
    if (entry.provider_id != null) {
        const provider = await getProvider(entry.provider_id);
        if (provider) {
            const apiKey = await getProviderApiKey(provider.id);
            if (apiKey) return { ...provider, apiKey };
        }
    }
    return findProviderForModel(entry.model_id);
}

/**
 * Builds the ordered candidate list for a turn.
 * Multi-model mode: saved selection in priority order — if a candidate is
 * rate limited (429) the next one is tried. Single mode: the requested model.
 */
export async function buildCandidates(requestedModel) {
    const selection = await getModelSelection().catch(() => null);
    const saved = [];

    if (selection?.multi && selection.models?.length) {
        for (const entry of selection.models) {
            const provider = await providerForSelection(entry);
            if (provider) {
                saved.push({
                    model: entry.model_id,
                    reqPerMin: entry.req_per_min,
                    contextLength: entry.context_length ?? null,
                    provider
                });
            }
        }
    }

    const fromSaved = model => saved.find(c => c.model === model);
    if (requestedModel) {
        // The model the user just picked in the modal is the model of the very
        // next turn, even in multi-fallback mode. Saved entries follow it as
        // fallbacks, but nothing outranks the explicit request.
        const requested = fromSaved(requestedModel);
        if (requested) {
            return [requested, ...saved.filter(c => c.model !== requestedModel)];
        }
        const provider = await findProviderForModel(requestedModel);
        if (provider) {
            const entry = selection?.models?.find(m => m.model_id === requestedModel);
            return [{
                model: requestedModel,
                reqPerMin: entry?.req_per_min ?? 0,
                contextLength: entry?.context_length ?? null,
                provider
            }, ...saved];
        }
    }

    return saved;
}

export async function* streamChat(messages, requestedModel, systemPrompt, tools = null, { signal = null } = {}) {
    const candidates = await buildCandidates(requestedModel);
    if (!candidates.length) {
        throw new Error(`No provider configured for model: ${requestedModel || "(none)"}`);
    }

    await enqueueAiRequest();

    // Per-model req/min admission: skip models whose 60s window is full; if
    // every candidate is full, wait for the soonest slot to free up. Models in
    // a 429 cooldown are skipped when an alternative exists.
    const available = candidates.filter(c => !isModelCoolingDown(c.model));
    const pool = available.length ? available : candidates;
    let usable = pool;
    for (;;) {
        usable = pool.filter(c => modelAdmissionWaitMs(c.model, c.reqPerMin) === 0);
        if (usable.length) break;
        const waits = pool
            .map(c => modelAdmissionWaitMs(c.model, c.reqPerMin))
            .filter(ms => ms > 0);
        const waitMs = Math.min(...waits);
        await new Promise(r => setTimeout(r, Number.isFinite(waitMs) ? waitMs : 1000));
    }

    const apiMessages = [...messages];
    if (systemPrompt) apiMessages.unshift({ role: "system", content: systemPrompt });

    let provider = null;
    let selectedModel = null;
    let res = null;

    for (let i = 0; i < usable.length; i++) {
        provider = usable[i].provider;
        selectedModel = usable[i].model;
        recordModelUse(selectedModel);

        // Ask the provider to send a final SSE chunk with token usage. Most
        // OpenAI-compatible APIs (including NVIDIA NIM) omit `usage` from a
        // stream unless this is set — without it the Usage dashboard gets no
        // LLM token data at all. Providers that reject it are retried below.
        const body = {
            model: selectedModel,
            stream: true,
            stream_options: { include_usage: true },
            messages: apiMessages
        };
        if (tools?.length > 0) body.tools = tools;

        // Full request payload goes to server.log only — the console stays minimal.
        log.detail("chat", "------------ sys & rag ------------");
        log.detail("chat", systemPrompt);
        log.detail("chat", "------------ messages ------------");
        log.detail("chat", JSON.stringify(messages, null, 2));
        log.detail("chat", "------------ tools ------------");
        log.detail("chat", tools?.map(t => t.function.name).join(", ") || "none");

        const baseUrl = provider.base_url.replace(/\/+$/, '').replace(/\/v1$/, '');

        const send = () => fetch(baseUrl + '/v1/chat/completions', {
            method: "POST",
            headers: headers(provider.apiKey),
            body: JSON.stringify(body),
            signal: signal || undefined,
            // Reuse pooled keep-alive connections to the provider (plan §6).
            dispatcher: keepAliveAgent
        });

        try {
            res = await send();
            if (res.status === 400 && body.stream_options) {
                const detail = await res.clone().text();
                if (/stream_options|include_usage|not support|unsupported|unknown field|unrecognized/i.test(detail)) {
                    log.detail("chat", `${provider.name} rejected stream_options — retrying without usage reporting`);
                    delete body.stream_options;
                    res.body?.cancel?.()?.catch?.(() => { });
                    res = await send();
                }
            }
        } catch (err) {
            // Aborted before the provider responded (e.g. client disconnected
            // while queued) — end gracefully, nothing to clean up.
            if (isAbort(err, signal)) return;
            throw err;
        }

        // Provider rate limit → cool this model down and fall back. The
        // cooldown keeps it out of the next turn's candidate pool too.
        if (res.status === 429) {
            markModelRateLimited(selectedModel);
            res.body?.cancel?.()?.catch?.(() => { });
            if (i < usable.length - 1) {
                log.warn("chat", `model ${selectedModel} rate limited — falling back to next model`);
                continue;
            }
        }
        break;
    }

    if (!res.ok) throw new Error(`API error ${res.status}: ${await res.text()}`);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            buf += decoder.decode(value, { stream: true });
            const lines = buf.split("\n");
            buf = lines.pop();

            for (const line of lines) {
                if (!line.startsWith("data:")) continue;
                const raw = line.slice(5).trim();
                if (raw === "[DONE]") return;

                let parsed;
                try { parsed = JSON.parse(raw); } catch { continue; }

                if (parsed.usage) {
                    yield {
                        type: "usage",
                        prompt_tokens: parsed.usage.prompt_tokens,
                        completion_tokens: parsed.usage.completion_tokens,
                        // OpenAI-compatible prefix-cache probe (plan §5):
                        // non-zero cached_tokens on turn 2+ confirms the
                        // prompt prefix is being served from cache.
                        cached_tokens: parsed.usage.prompt_tokens_details?.cached_tokens ?? null
                    };
                }

                const delta = parsed.choices?.[0]?.delta;
                if (delta) {
                    if (delta.content) yield { type: "delta", content: delta.content };
                    if (delta.tool_calls) yield { type: "tool_calls", tool_calls: delta.tool_calls };
                }
            }
        }
    } catch (err) {
        // Aborted mid-stream (client disconnected): cancel the provider
        // request and end the generator instead of surfacing an error.
        if (isAbort(err, signal)) {
            try { await reader.cancel(); } catch { }
            return;
        }
        throw err;
    }
}

function isAbort(err, signal) {
    return signal?.aborted === true || err?.name === "AbortError";
}
