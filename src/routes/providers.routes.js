import express from "express";
import {
    createProvider,
    deleteProvider,
    getProvider,
    getProviderApiKey,
    getProviders,
    setProviderModels,
    updateProvider
} from "../db/providers.repo.js";
import { fetchModelsForProviderId, getAvailableModels } from "../services/provider.service.js";
import { getModelSelection, setModelSelection } from "../db/model-selection.repo.js";

const router = express.Router();

function validateProviderInput({ name, baseUrl, apiKeyEnv, models }) {
    if (!name || !baseUrl || !apiKeyEnv) {
        return "Missing required fields";
    }
    if (!models || !models.length) {
        return "At least one model must be selected";
    }
    return null;
}

router.get("/providers", async (req, res) => {
    try {
        const providers = await getProviders();
        res.json(providers);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get("/providers/:id", async (req, res) => {
    try {
        const provider = await getProvider(req.params.id);
        if (!provider) return res.status(404).json({ error: "Provider not found" });
        res.json(provider);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post("/providers", async (req, res) => {
    try {
        const { name, baseUrl, apiKeyEnv, models } = req.body;
        const validationError = validateProviderInput(req.body);
        if (validationError) return res.status(400).json({ success: false, error: validationError });

        const normalizedBaseUrl = normalizeBaseUrlSafe(baseUrl);
        if (!normalizedBaseUrl) {
            return res.status(400).json({ success: false, error: "Invalid base URL" });
        }

        const id = await createProvider(name, normalizedBaseUrl, apiKeyEnv);
        await setProviderModels(id, models);
        const provider = await getProvider(id);
        res.json({ success: true, provider });
    } catch (err) {
        if (err.message.includes("UNIQUE constraint failed")) {
            return res.status(400).json({ success: false, error: "Provider name already exists" });
        }
        res.status(400).json({ success: false, error: err.message });
    }
});

router.put("/providers/:id", async (req, res) => {
    try {
        const { name, baseUrl, apiKeyEnv, models } = req.body;
        const validationError = validateProviderInput(req.body);
        if (validationError) return res.status(400).json({ success: false, error: validationError });

        const normalizedBaseUrl = normalizeBaseUrlSafe(baseUrl);
        if (!normalizedBaseUrl) {
            return res.status(400).json({ success: false, error: "Invalid base URL" });
        }

        await updateProvider(req.params.id, name, normalizedBaseUrl, apiKeyEnv);
        await setProviderModels(req.params.id, models);
        const provider = await getProvider(req.params.id);
        res.json({ success: true, provider });
    } catch (err) {
        if (err.message.includes("UNIQUE constraint failed")) {
            return res.status(400).json({ success: false, error: "Provider name already exists" });
        }
        res.status(400).json({ success: false, error: err.message });
    }
});

router.delete("/providers/:id", async (req, res) => {
    try {
        await deleteProvider(req.params.id);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

router.post("/providers/:id/fetch-models", async (req, res) => {
    try {
        const models = await fetchModelsForProviderId(req.params.id);
        res.json({ success: true, models });
    } catch (err) {
        if (err.notFound) return res.status(404).json({ success: false, error: err.message });
        if (err instanceof TypeError && err.message.includes("fetch")) {
            return res.status(400).json({ success: false, error: "Network error - check base URL and connectivity" });
        }
        res.status(400).json({ success: false, error: err.message });
    }
});

// --- Models ---
router.get("/models", async (req, res) => {
    try {
        const { source, models } = await getAvailableModels();
        res.json({ source, models });
    } catch (err) {
        res.status(503).json({ error: "Could not load models from the database", source: "none" });
    }
});

// --- Model selection (Models popup on the chat page) ---
router.get("/model-selection", async (req, res) => {
    try {
        res.json(await getModelSelection());
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post("/model-selection", async (req, res) => {
    try {
        const { multi = false, models = [] } = req.body || {};
        if (models.length && !models.some(m => m?.model_id)) {
            return res.status(400).json({ error: "No models selected" });
        }
        await setModelSelection(multi, models);
        res.json(await getModelSelection());
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

export default router;

// Trims trailing slashes and a trailing /v1, returns null for invalid URLs
function normalizeBaseUrlSafe(baseUrl) {
    try {
        let normalized = baseUrl.trim();
        new URL(normalized);
        return normalized.replace(/\/+$/, '').replace(/\/v1$/, '');
    } catch {
        return null;
    }
}
