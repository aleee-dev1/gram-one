import { get, run } from "./index.js";
import { getPort } from "../config.js";

export const WEB_KEY_ENV_DEFAULTS = {
    tavily: "TAVILY_API_KEY",
    exa: "EXA_API_KEY",
    you: "YOU_API_KEY"
};

export function getConfig() {
    return get(
        "SELECT base_url, rate_limit, tavily_api_key_env, exa_api_key_env, you_api_key_env FROM config WHERE id = 1"
    );
}

// Only the *names* of the environment variables are stored — the keys
// themselves are resolved from process.env at call time (see web-helper.js).
export function updateConfig(baseUrl, rateLimit, webKeys = {}) {
    return run(
        `UPDATE config SET base_url = ?, rate_limit = ?,
                            tavily_api_key_env = ?, exa_api_key_env = ?, you_api_key_env = ?
          WHERE id = 1`,
        [
            baseUrl,
            rateLimit,
            webKeys.tavily?.trim() || WEB_KEY_ENV_DEFAULTS.tavily,
            webKeys.exa?.trim() || WEB_KEY_ENV_DEFAULTS.exa,
            webKeys.you?.trim() || WEB_KEY_ENV_DEFAULTS.you
        ]
    );
}

// ── embedding settings ───────────────────────────────────────────────────────

export function getEmbeddingConfig() {
    return get(
        `SELECT embedding_mode, embedding_model, embedding_provider_id,
                embedding_llama_command, embedding_llama_model_path,
                embedding_port, embedding_dims,
                indexed_with_model, indexed_with_dims
         FROM config WHERE id = 1`
    );
}

export function updateEmbeddingConfig({ mode, model = null, providerId = null, llamaCommand = null, llamaModelPath = null, port = getPort("llama-server"), dims = null }) {
    return run(
        `UPDATE config SET embedding_mode = ?, embedding_model = ?, embedding_provider_id = ?,
                           embedding_llama_command = ?, embedding_llama_model_path = ?,
                           embedding_port = ?, embedding_dims = ?
          WHERE id = 1`,
        [mode, model, providerId, llamaCommand, llamaModelPath, String(port), dims]
    );
}

// Records which embedding model the stored data was last (re)indexed with.
export function setIndexedWithModel(model, dims) {
    return run("UPDATE config SET indexed_with_model = ?, indexed_with_dims = ? WHERE id = 1", [model, dims]);
}
