/** Selected models for the chat composer: priority order, req/min limits,
 *  and the multi-model fallback toggle (persisted in config.model_multi). **/

import { all, get, run } from "./index.js";

export async function getModelSelection() {
    const row = await get("SELECT model_multi FROM config WHERE id = 1");
    const models = await all(`
        SELECT provider_id, model_id, req_per_min, context_length, priority
        FROM selected_models
        ORDER BY priority ASC
    `);
    return { multi: !!(row?.model_multi), models };
}

export async function setModelSelection(multi, models) {
    await run("UPDATE config SET model_multi = ? WHERE id = 1", [multi ? 1 : 0]);
    await run("DELETE FROM selected_models");
    let priority = 0;
    for (const m of models || []) {
        if (!m?.model_id) continue;
        const contextLength = m.context_length == null ? null : (parseInt(m.context_length) || null);
        await run(
            "INSERT OR REPLACE INTO selected_models (provider_id, model_id, req_per_min, context_length, priority) VALUES (?, ?, ?, ?, ?)",
            [m.provider_id ?? null, m.model_id, parseInt(m.req_per_min) || 0, contextLength, priority++]
        );
    }
}
