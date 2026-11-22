import test from "node:test";
import assert from "node:assert/strict";
import { mock } from "node:test";
import esmock from "esmock";

import { silentLog } from "./helpers.js";
import * as chatDirect from "../src/ai/chat.js";

async function loadChat(selection) {
    return esmock("../src/ai/chat.js", {
        "../src/db/model-selection.repo.js": { getModelSelection: async () => selection },
        "../src/db/config.repo.js": { getConfig: async () => ({ rate_limit: 0 }) },
        "../src/db/providers.repo.js": {
            getProviders: async () => [{ id: 1, name: "A", base_url: "http://a.test" }],
            getEnabledModelsForProvider: async () => ["old-model", "new-model"],
            getProvider: async id => ({ id, name: "A", base_url: "http://a.test" }),
            getProviderApiKey: async () => "test-key"
        },
        "../src/logger.js": { log: silentLog }
    });
}

const SAVED = [
    { provider_id: 1, model_id: "old-model", req_per_min: 2, context_length: null },
    { provider_id: 1, model_id: "new-model", req_per_min: 3, context_length: null }
];

test("the model just chosen in the modal is the next turn's first candidate", async () => {
    const chat = await loadChat({ multi: true, models: SAVED });
    const candidates = await chat.buildCandidates("new-model");
    assert.deepEqual(candidates.map(c => c.model), ["new-model", "old-model"]);
    assert.equal(candidates[0].reqPerMin, 3, "its own req/min limit travels with it");
});

test("single mode still uses exactly the requested model", async () => {
    const chat = await loadChat({ multi: false, models: SAVED });
    const candidates = await chat.buildCandidates("new-model");
    assert.deepEqual(candidates.map(c => c.model), ["new-model"]);
});

test("a 429 puts a model in cooldown so it is skipped on the next turn", () => {
    chatDirect.markModelRateLimited("old-model");
    assert.equal(chatDirect.isModelCoolingDown("old-model"), true);

    const now = Date.now();
    const restore = mock.method(Date, "now", () => now + 61_000);
    try {
        assert.equal(chatDirect.isModelCoolingDown("old-model"), false);
    } finally {
        restore.mock.restore();
    }
});
