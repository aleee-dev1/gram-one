import express from "express";
import { pickContextLength } from "../services/provider.service.js";
import {
    getConfig,
    updateConfig,
    WEB_KEY_ENV_DEFAULTS
} from "../db/config.repo.js";

const router = express.Router();

router.get("/config", async (req, res) => {
    try {
        const config = await getConfig();
        res.json(config || {
            base_url: "",
            rate_limit: 0,
            tavily_api_key_env: WEB_KEY_ENV_DEFAULTS.tavily,
            exa_api_key_env: WEB_KEY_ENV_DEFAULTS.exa,
            you_api_key_env: WEB_KEY_ENV_DEFAULTS.you
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post("/config", async (req, res) => {
    try {
        const { baseUrl = "", rateLimit = 0, tavilyKeyEnv, exaKeyEnv, youKeyEnv } = req.body;

        // Only env-var *names* are persisted; the keys are resolved from
        // process.env at call time by web-helper.js.
        await updateConfig(baseUrl, rateLimit, {
            tavily: tavilyKeyEnv,
            exa: exaKeyEnv,
            you: youKeyEnv
        });
        res.json({ success: true });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

router.post("/test/tavily", async (req, res) => {
    try {
        const config = await getConfig();
        const envName = config?.tavily_api_key_env || WEB_KEY_ENV_DEFAULTS.tavily;
        const apiKey = process.env[envName];
        if (!apiKey) return res.status(400).json({ success: false, error: `${envName} not set in environment` });
        const r = await fetch("https://api.tavily.com/search", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ api_key: apiKey, query: "test", max_results: 1 })
        });
        if (!r.ok) throw new Error(`API returned ${r.status}`);
        res.json({ success: true });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

router.post("/test/provider-models", async (req, res) => {
    try {
        const { baseUrl, apiKeyEnv } = req.body;
        if (!baseUrl || !apiKeyEnv) return res.status(400).json({ success: false, error: "Missing baseUrl or apiKeyEnv" });

        const apiKey = process.env[apiKeyEnv];
        if (!apiKey) {
            return res.status(400).json({ success: false, error: `Environment variable ${apiKeyEnv} not set or empty` });
        }

        let normalizedBaseUrl = baseUrl.trim();
        try {
            new URL(normalizedBaseUrl);
        } catch {
            return res.status(400).json({ success: false, error: "Invalid base URL" });
        }
        normalizedBaseUrl = normalizedBaseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');

        const r = await fetch(normalizedBaseUrl + "/v1/models", {
            headers: { Authorization: `Bearer ${apiKey}` }
        });

        if (!r.ok) {
            const errorText = await r.text();
            if (r.status === 401) {
                return res.status(400).json({ success: false, error: "Authentication failed - invalid API key" });
            }
            if (r.status === 404) {
                return res.status(400).json({ success: false, error: "Models endpoint not found - check base URL" });
            }
            return res.status(400).json({ success: false, error: `Failed to fetch models: ${r.status} ${errorText}` });
        }

        const data = await r.json();
        if (!data.data || !Array.isArray(data.data)) {
            return res.status(400).json({ success: false, error: "Invalid API response format" });
        }

        const models = data.data
            .filter(m => m.id)
            .map(m => ({ id: m.id, name: m.id, context_length: pickContextLength(m) }))
            .sort((a, b) => a.id.localeCompare(b.id));

        res.json({ success: true, models });
    } catch (err) {
        if (err instanceof TypeError && err.message.includes("fetch")) {
            return res.status(400).json({ success: false, error: "Network error - check base URL and connectivity" });
        }
        res.status(400).json({ success: false, error: err.message });
    }
});

export default router;
