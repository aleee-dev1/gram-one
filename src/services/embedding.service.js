import fs from "fs";
import { all, get, run, refreshMessagesCollection, resetMessagesCollection, getMessagesCollection } from "../db/index.js";
import { getEmbeddingConfig, updateEmbeddingConfig, setIndexedWithModel } from "../db/config.repo.js";
import { getProvider, getProviderApiKey } from "../db/providers.repo.js";
import { isLlamaServerUp, startLlamaServer, llamaUrl, stopLlamaServer } from "../ai/llama-server.js";
import { embedText } from "../ai/embeddings.js";
import { reindexAllTools, countAllTools } from "../mcp/manager.js";
import { refreshToolCache } from "./tool-cache.service.js";
import { log } from "../logger.js";
import { getPort } from "../config.js";

// ── shared test request ──────────────────────────────────────────────────────

async function testEmbeddingEndpoint(url, body, apiKey = null) {
    const headers = { "Content-Type": "application/json" };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const res = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body)
    });

    if (!res.ok) {
        const text = await res.text();
        throw new Error(`Embedding API error ${res.status}: ${text.slice(0, 300)}`);
    }

    const data = await res.json();
    const embedding = data?.data?.[0]?.embedding;
    if (!Array.isArray(embedding) || !embedding.length) {
        throw new Error("Embedding API returned no vector");
    }
    return embedding.length;
}

// ── indexed-with tracking ────────────────────────────────────────────────────

// Identifier of the embedding model the *current* config would embed with
// (external model name, or the self-hosted .gguf model path).
function currentModelIdentifier(config) {
    if (!config?.embedding_mode) return null;
    if (config.embedding_mode === "selfhost") {
        return config.embedding_llama_model_path || "selfhost";
    }
    return config.embedding_model || null;
}

// ── config save ──────────────────────────────────────────────────────────────

async function saveEmbeddingConfig(fields) {
    const prev = await getEmbeddingConfig();
    await updateEmbeddingConfig(fields);

    // Record what the stored data is indexed with the first time a model is
    // configured (nothing indexed yet, or legacy data without a marker).
    // After a model change this is deliberately left stale so the UI can
    // detect the mismatch and offer a re-index.
    if (!prev?.indexed_with_model) {
        await setIndexedWithModel(currentModelIdentifier({
            embedding_mode: fields.mode,
            embedding_model: fields.model,
            embedding_llama_model_path: fields.llamaModelPath
        }), fields.dims ?? null);
    }

    const dimsChanged = (prev?.embedding_dims ?? null) !== (fields.dims ?? null);

    if (dimsChanged) {
        // Stored embeddings are kept — the user may switch back to the
        // previous model, which makes them valid again. getTopTools ignores
        // vectors whose dimensions don't match the current query embedding,
        // and Chroma collections are dimension-scoped. The manual Re-index
        // (banner in settings) replaces the old data with new-model vectors.
        await refreshMessagesCollection();
        // Tool cache reloads from the DB; mismatched-dimension vectors stay
        // excluded from ranking until re-indexed (plan §2 invalidation).
        void refreshToolCache("embedding config changed");
        log.warn("embeddings", "embedding model changed — stored embeddings are kept but ignored until re-indexed");
        log.detail("embeddings", "use Re-index in settings to rebuild tool embeddings and message memory");
    }
}

// ── self-hosted (llama.cpp + nomic) ──────────────────────────────────────────

/**
 * Validates the self-host setup, spawns/checks llama-server, verifies an
 * actual embedding request works, and (on success) saves the preference.
 */
export async function testSelfHost({ command, modelPath, port = getPort("llama-server") }) {
    port = String(port || getPort("llama-server"));

    if (!command?.trim()) return { success: false, error: "llama-server command is required" };
    if (!modelPath?.trim()) return { success: false, error: "Model path is required" };

    if (!fs.existsSync(modelPath.trim())) {
        return { success: false, error: `Model file not found: ${modelPath.trim()}` };
    }

    // Same model as currently configured → nothing to test or save.
    const current = await getEmbeddingConfig();
    if (current?.embedding_mode === "selfhost" &&
        (current.embedding_llama_command || "").trim() === command.trim() &&
        (current.embedding_llama_model_path || "").trim() === modelPath.trim() &&
        String(current.embedding_port || getPort("llama-server")) === port) {
        return { success: false, alreadyUsing: true, message: "Already using this model — nothing to change." };
    }

    // Spawn (or reuse) llama-server and wait until it is serving
    const started = await startLlamaServer({
        command: command.trim(),
        modelPath: modelPath.trim(),
        port
    });

    if (!started.ready) {
        return { success: false, error: started.error || "llama-server did not become ready" };
    }

    // Verify an actual embedding request round-trips
    let dims;
    try {
        dims = await testEmbeddingEndpoint(`${llamaUrl(port)}/v1/embeddings`, {
            model: "nomic-embed-text-v1.5",
            input: ["embedding test"]
        });
    } catch (err) {
        return { success: false, error: `llama-server is up but embeddings failed: ${err.message}` };
    }

    await saveEmbeddingConfig({
        mode: "selfhost",
        llamaCommand: command.trim(),
        llamaModelPath: modelPath.trim(),
        port,
        dims
    });

    return {
        success: true,
        dims,
        reused: started.reused,
        message: `Self-hosted embeddings are working (${dims} dims). llama-server is running on port ${port} and will start automatically with the app.`
    };
}

// ── external provider ────────────────────────────────────────────────────────

export async function testExternal({ providerId, model }) {
    if (!providerId) return { success: false, error: "Select a provider first" };
    if (!model?.trim()) return { success: false, error: "Select an embedding model first" };

    const provider = await getProvider(providerId);
    if (!provider) return { success: false, error: "Provider not found" };

    // Same provider + model as currently configured → nothing to test or save.
    const current = await getEmbeddingConfig();
    if (current?.embedding_mode === "external" &&
        current.embedding_provider_id === Number(providerId) &&
        current.embedding_model === model.trim()) {
        return { success: false, alreadyUsing: true, message: "Already using this model — nothing to change." };
    }

    const apiKey = await getProviderApiKey(provider.id);
    if (!apiKey) {
        return { success: false, error: `Environment variable ${provider.api_key_env} not set or empty` };
    }

    const baseUrl = provider.base_url.replace(/\/+$/, '').replace(/\/v1$/, '');

    let dims;
    try {
        dims = await testEmbeddingEndpoint(baseUrl + "/v1/embeddings", {
            model: model.trim(),
            input: ["embedding test"]
        }, apiKey);
    } catch (err) {
        return { success: false, error: err.message };
    }

    await saveEmbeddingConfig({
        mode: "external",
        model: model.trim(),
        providerId: Number(providerId),
        dims
    });

    // Switched away from self-host — stop the local llama-server if one is
    // running (no-op when nothing is tracked).
    const llamaStopped = stopLlamaServer();

    return {
        success: true,
        dims,
        message: `External embeddings are working (${dims} dims) via ${provider.name} / ${model.trim()}.${llamaStopped ? " Local llama-server stopped." : ""}`
    };
}

// ── full re-index ────────────────────────────────────────────────────────────

// Items that carry embeddings and are affected by an embedding model change.
const REINDEX_MESSAGES_WHERE = "role IN ('user', 'assistant') AND LENGTH(TRIM(content)) > 0";

let reindexState = { running: false, done: 0, total: 0, label: "", error: null, success: null };

export function getReindexProgress() {
    return { ...reindexState };
}

export async function getReindexSummary() {
    const config = await getEmbeddingConfig();
    // Count live tools (listTools from connected servers) — the stored
    // mcp_tools snapshot can differ from what servers actually expose.
    const tools = await countAllTools();
    const messages = (await get(`SELECT COUNT(*) AS n FROM messages WHERE ${REINDEX_MESSAGES_WHERE}`))?.n ?? 0;
    const currentModel = currentModelIdentifier(config);

    return {
        tools,
        messages,
        total: tools + messages,
        indexedWith: config?.indexed_with_model ? {
            model: config.indexed_with_model,
            dims: config.indexed_with_dims ?? null
        } : null,
        current: {
            mode: config?.embedding_mode || null,
            model: currentModel,
            dims: config?.embedding_dims ?? null
        },
        needsReindex: !!(config?.indexed_with_model && currentModel && config.indexed_with_model !== currentModel)
    };
}

/**
 * Starts a full re-index (all messages + all MCP tools) with the current
 * embedding model, in the background. Poll getReindexProgress() for status.
 */
export async function startReindex() {
    if (reindexState.running) {
        return { started: false, error: "A re-index is already running", ...getReindexProgress() };
    }

    const summary = await getReindexSummary();
    if (!summary.total) {
        return { started: false, error: "Nothing to index (no tools or messages found)" };
    }

    reindexState = { running: true, done: 0, total: 0, label: "Starting re-index...", error: null, success: null };

    runReindex()
        .then(async () => {
            // runReindex may have found nothing to index after all.
            if (reindexState.total === 0) {
                reindexState.running = false;
                reindexState.success = "Nothing to index (no tools or messages found).";
                return;
            }

            // Data is now in sync with the current model — record it.
            const config = await getEmbeddingConfig();
            const currentModel = currentModelIdentifier(config);
            if (currentModel) {
                await setIndexedWithModel(currentModel, config?.embedding_dims ?? null);
            }
            reindexState.running = false;
            reindexState.success = `Re-indexed ${reindexState.done} items${currentModel ? ` with ${currentModel}` : ""}. Semantic search is up to date.`;
            // Tool embeddings were rewritten → refresh the cache (plan §2).
            void refreshToolCache("re-index complete");
        })
        .catch(err => {
            reindexState.running = false;
            reindexState.error = err.message;
            log.error("reindex", `failed: ${err.message}`);
            log.detail("reindex", err.stack || err.message);
        });

    return { started: true, total: summary.total };
}

async function runReindex() {
    reindexState.label = "Counting items to index...";

    // Recount right before indexing so the progress bar matches reality:
    // live tool lists can differ from the stored mcp_tools snapshot (that
    // mismatch is what made "total" and indexed counts disagree before).
    const rows = await all(
        `SELECT m.id, m.conversation_id, m.role, m.content, c.project_id
         FROM messages m JOIN conversations c ON c.id = m.conversation_id
         WHERE ${REINDEX_MESSAGES_WHERE} ORDER BY m.id ASC`
    );
    const toolCount = await countAllTools();
    reindexState.total = rows.length + toolCount;
    reindexState.done = 0;

    if (reindexState.total === 0) return;

    const tick = (label) => {
        reindexState.done += 1;
        reindexState.label = label;
    };

    // 1) Messages: re-embed every user/assistant message with the current
    //    model. The Chroma collection is rebuilt from scratch so vectors left
    //    by a previous model with the same dimensions are purged.
    if (rows.length) {
        reindexState.label = "Preparing messages collection...";
        await resetMessagesCollection();
        const collection = getMessagesCollection();

        for (const row of rows) {
            const embedding = await embedText(row.content);
            if (embedding) {
                await run("UPDATE messages SET embedding = ? WHERE id = ?", [JSON.stringify(embedding), row.id]);
                if (collection) {
                    try {
                        await collection.upsert({
                            ids: [String(row.id)],
                            embeddings: [embedding],
                            metadatas: [{
                                conversation_id: Number(row.conversation_id),
                                role: row.role,
                                created_at: Date.now(),
                                project_id: Number(row.project_id || 0)
                            }],
                            documents: [row.content]
                        });
                    } catch (e) {
                        log.warn("reindex", `chroma upsert failed for message ${row.id}: ${e.message}`);
                    }
                }
            }
            tick(`message ${row.id}`);
        }
    }

    // 2) MCP tools: re-embed every tool description from the live servers.
    await reindexAllTools((toolName, serverName) => tick(`${serverName}/${toolName}`));

    // 3) Now that the new-model data exists, drop leftover tool vectors from
    //    a previous model (e.g. tools of servers that were disconnected
    //    during the re-index) — they can never match the current dims again.
    const dims = (await getEmbeddingConfig())?.embedding_dims;
    if (dims) {
        const toolRows = await all("SELECT id, embedding FROM mcp_tools");
        for (const row of toolRows) {
            let stale = false;
            try {
                const vec = JSON.parse(row.embedding);
                stale = Array.isArray(vec) && vec.length !== dims;
            } catch { }
            if (stale) await run("DELETE FROM mcp_tools WHERE id = ?", [row.id]);
        }
    }
}

// ── status for the settings page ─────────────────────────────────────────────

export async function getEmbeddingStatus() {
    const config = await getEmbeddingConfig();

    let llama = { running: false, ready: false, port: config?.embedding_port || getPort("llama-server") };
    if (config?.embedding_mode === "selfhost") {
        const status = await isLlamaServerUp(config.embedding_port || getPort("llama-server"));
        llama = { running: status.up, ready: status.ready, port: String(config.embedding_port || getPort("llama-server")) };
    }

    const currentModel = currentModelIdentifier(config);
    const indexedWith = config?.indexed_with_model ? {
        model: config.indexed_with_model,
        dims: config.indexed_with_dims ?? null
    } : null;

    return {
        configured: !!config?.embedding_mode,
        mode: config?.embedding_mode || null,
        dims: config?.embedding_dims || null,
        indexedWith,
        needsReindex: !!(indexedWith && currentModel && indexedWith.model !== currentModel),
        selfhost: config?.embedding_mode === "selfhost" ? {
            command: config.embedding_llama_command,
            modelPath: config.embedding_llama_model_path,
            port: config.embedding_port
        } : null,
        external: config?.embedding_mode === "external" ? {
            providerId: config.embedding_provider_id,
            model: config.embedding_model
        } : null,
        llama
    };
}

/**
 * Called on app startup: spawns the saved llama-server (if self-host mode)
 * before MCP indexing so tool embeddings work immediately.
 */
export async function startEmbeddingServerOnBoot() {
    const config = await getEmbeddingConfig();
    if (config?.embedding_mode !== "selfhost") return;

    if (!config.embedding_llama_command || !config.embedding_llama_model_path) {
        log.warn("llama-server", "self-host mode configured but command/model path missing");
        return;
    }

    log.detail("llama-server", "starting saved self-hosted embedding server...");
    const started = await startLlamaServer({
        command: config.embedding_llama_command,
        modelPath: config.embedding_llama_model_path,
        port: config.embedding_port || getPort("llama-server")
    });

    // Status lines (Started serving / Could not start serving) are emitted by
    // startLlamaServer itself; only record the extra context here.
    if (!started.ready) {
        log.detail("llama-server", `boot startup failed: ${started.error}`);
    }
}
