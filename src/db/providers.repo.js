import { all, get, run } from "./index.js";

export async function getProviders() {
    const providers = await all("SELECT id, name, base_url, api_key_env, created_at, updated_at FROM providers ORDER BY name ASC");
    for (const provider of providers) {
        provider.models = await all("SELECT id, model_id, enabled, context_length FROM provider_models WHERE provider_id = ?", [provider.id]);
    }
    return providers;
}

export async function getProvider(id) {
    const provider = await get("SELECT id, name, base_url, api_key_env, created_at, updated_at FROM providers WHERE id = ?", [id]);
    if (provider) {
        provider.models = await all("SELECT id, model_id, enabled, context_length FROM provider_models WHERE provider_id = ?", [provider.id]);
    }
    return provider;
}

export function createProvider(name, baseUrl, apiKeyEnv) {
    return new Promise((res, rej) =>
        run("INSERT INTO providers (name, base_url, api_key_env) VALUES (?, ?, ?)", [name, baseUrl, apiKeyEnv]).then(result => res(result.lastID), rej)
    );
}

export function updateProvider(id, name, baseUrl, apiKeyEnv) {
    return run("UPDATE providers SET name = ?, base_url = ?, api_key_env = ?, updated_at = unixepoch() WHERE id = ?", [name, baseUrl, apiKeyEnv, id]);
}

export function deleteProvider(id) {
    return run("DELETE FROM providers WHERE id = ?", [id]);
}

export async function setProviderModels(providerId, models) {
    // Non-destructive sync of the model list. Existing rows are never
    // deleted or re-created: re-selected models are only flipped back to
    // enabled and their stored context_length is preserved, deselected
    // models are disabled (row kept). Only genuinely new models are
    // inserted.
    const existingRows = await all(
        "SELECT id, model_id, enabled, context_length FROM provider_models WHERE provider_id = ?",
        [providerId]
    );
    const existingByModelId = new Map(existingRows.map(r => [r.model_id, r]));
    const submittedIds = new Set(models.map(m => m.model_id));

    for (const model of models) {
        const row = existingByModelId.get(model.model_id);
        if (row) {
            // Existing entry: enable in place, never override stored data.
            if (!row.enabled) {
                await run("UPDATE provider_models SET enabled = 1 WHERE id = ?", [row.id]);
            }
        } else if (model.enabled) {
            const contextLength = model.context_length == null ? null : (parseInt(model.context_length) || null);
            await run(
                "INSERT INTO provider_models (provider_id, model_id, enabled, context_length) VALUES (?, ?, 1, ?)",
                [providerId, model.model_id, contextLength]
            );
        }
    }

    // Models left out of the submission were deselected — disable them
    // instead of deleting so their configuration survives.
    for (const row of existingRows) {
        if (!submittedIds.has(row.model_id) && row.enabled) {
            await run("UPDATE provider_models SET enabled = 0 WHERE id = ?", [row.id]);
        }
    }
}

export async function getEnabledModelsForProvider(providerId) {
    const rows = await all("SELECT model_id FROM provider_models WHERE provider_id = ? AND enabled = 1", [providerId]);
    return rows.map(r => r.model_id);
}

export async function getProviderApiKey(providerId) {
    const provider = await get("SELECT api_key_env FROM providers WHERE id = ?", [providerId]);
    if (!provider) return null;
    return process.env[provider.api_key_env] || null;
}
