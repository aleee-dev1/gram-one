import { getEmbeddingConfig } from "../db/config.repo.js";
import { getProvider, getProviderApiKey } from "../db/providers.repo.js";
import { llamaUrl } from "./llama-server.js";
import { getPort } from "../config.js";
import { keepAliveAgent } from "./http-agent.js";
import { log } from "../logger.js";
import { recordEmbedding } from "../services/usage.service.js";

const headers = (apiKey) => ({
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`
});

// nomic-embed-text-v1.5 is an instruct model: prefixing inputs noticeably
// improves retrieval quality. Only applied for the self-hosted model.
const NOMIC_PREFIX = {
    document: "search_document: ",
    query: "search_query: "
};

async function selfHostEmbed(text, config, kind) {
    const port = config.embedding_port || getPort("llama-server");
    const input = NOMIC_PREFIX[kind] + text;

    const res = await fetch(`${llamaUrl(port)}/v1/embeddings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "nomic-embed-text-v1.5", input: [input] }),
        dispatcher: keepAliveAgent
    });
    if (!res.ok) {
        log.warn("embeddings", `llama-server warning ${res.status}: ${await res.text()}`);
        return null;
    }
    const data = await res.json();
    // llama-server does not always report `usage`; still count the call.
    void recordEmbedding({
        provider: "selfhost",
        model: config.embedding_llama_model_path || "nomic-embed-text-v1.5",
        prompt: data?.usage?.prompt_tokens || 0,
        total: data?.usage?.total_tokens || data?.usage?.prompt_tokens || 0
    });
    return data?.data?.[0]?.embedding || null;
}

async function externalEmbed(text, config) {
    const provider = await getProvider(config.embedding_provider_id);
    if (!provider) {
        log.warn("embeddings", "configured embedding provider not found");
        return null;
    }
    const apiKey = await getProviderApiKey(provider.id);
    if (!apiKey) {
        log.warn("embeddings", `environment variable ${provider.api_key_env} not set`);
        return null;
    }

    const baseUrl = provider.base_url.replace(/\/+$/, '').replace(/\/v1$/, '');
    const url = baseUrl + "/v1/embeddings";
    const body = JSON.stringify({ model: config.embedding_model, input: [text] });

    // Retry briefly on 429 (provider capacity errors are transient).
    const maxAttempts = 3;
    let res;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        res = await fetch(url, {
            method: "POST",
            headers: headers(apiKey),
            body,
            dispatcher: keepAliveAgent
        });
        if (res.status !== 429) break;
        if (attempt < maxAttempts) {
            await new Promise(r => setTimeout(r, attempt * 2000));
        }
    }

    if (!res.ok) {
        log.warn("embeddings", `API warning ${res.status}: ${await res.text()}`);
        return null;
    }
    const data = await res.json();
    void recordEmbedding({
        provider: provider.name,
        model: config.embedding_model,
        prompt: data?.usage?.prompt_tokens || 0,
        total: data?.usage?.total_tokens || data?.usage?.prompt_tokens || 0
    });
    return data?.data?.[0]?.embedding || null;
}

/**
 * Embeds text using the configured embedding backend.
 *
 * @param {string} text
 * @param {{ kind?: "document" | "query" }} opts - kind only affects the
 *   self-hosted nomic model's instruct prefixes ("search_document: " /
 *   "search_query: ").
 * @returns {number[] | null} embedding vector, or null when embeddings are
 *   not configured or the backend fails (callers degrade gracefully).
 */
export async function embedText(text, { kind = "document" } = {}) {
    try {
        const config = await getEmbeddingConfig();

        if (!config?.embedding_mode) return null;

        if (config.embedding_mode === "selfhost") {
            return await selfHostEmbed(text, config, kind);
        }
        if (config.embedding_mode === "external") {
            if (!config.embedding_model || !config.embedding_provider_id) return null;
            return await externalEmbed(text, config);
        }

        return null;
    } catch (err) {
        log.warn("embeddings", `embedText error: ${err.message}`);
        return null;
    }
}
