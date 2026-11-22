import { getProvider, getProviderApiKey, getProviders } from "../db/providers.repo.js";

export function normalizeBaseUrl(baseUrl) {
    let normalized = baseUrl.trim();
    new URL(normalized); // throws on invalid URL
    return normalized.replace(/\/+$/, '').replace(/\/v1$/, '');
}

// Providers report the context window under various field names — pick the
// first one that exists, null when none matches.
export function pickContextLength(model) {
    const value = model?.context_length
        ?? model?.context_window
        ?? model?.max_model_len
        ?? model?.max_input_tokens
        ?? model?.context_length_tokens
        ?? null;
    return value == null ? null : value;
}

export async function fetchProviderModels(baseUrl, apiKey) {
    const r = await fetch(normalizeBaseUrl(baseUrl) + "/v1/models", {
        headers: { Authorization: `Bearer ${apiKey}` }
    });

    if (!r.ok) {
        const errorText = await r.text();
        if (r.status === 401) {
            throw new Error("Authentication failed - invalid API key");
        }
        if (r.status === 404) {
            throw new Error("Models endpoint not found - check base URL");
        }
        throw new Error(`Failed to fetch models: ${r.status} ${errorText}`);
    }

    const data = await r.json();
    if (!data.data || !Array.isArray(data.data)) {
        throw new Error("Invalid API response format");
    }

    return data.data
        .filter(m => m.id)
        .map(m => ({ id: m.id, name: m.id, context_length: pickContextLength(m) }))
        .sort((a, b) => a.id.localeCompare(b.id));
}

export async function fetchModelsForProviderId(providerId) {
    const provider = await getProvider(providerId);
    if (!provider) {
        const err = new Error("Provider not found");
        err.notFound = true;
        throw err;
    }

    const apiKey = await getProviderApiKey(providerId);
    if (!apiKey) {
        throw new Error(`Environment variable ${provider.api_key_env} not set or empty`);
    }

    return fetchProviderModels(provider.base_url, apiKey);
}

// Serves the model list purely from the DB. provider_models already stores
// which models are enabled and their context_length (captured when models
// were fetched from the provider in Settings), so listing needs no network
// round-trips and is instant.
export async function getAvailableModels() {
    const providers = await getProviders();
    if (!providers || !providers.length) {
        return { source: "db", models: [] };
    }

    const allModels = providers.flatMap(provider =>
        provider.models
            .filter(m => m.enabled)
            .map(m => ({
                id: m.model_id,
                name: m.model_id,
                provider_id: provider.id,
                provider_name: provider.name,
                context_length: m.context_length ?? null
            }))
            .sort((a, b) => a.id.localeCompare(b.id))
    );

    return { source: "db", models: allModels };
}
