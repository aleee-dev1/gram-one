import express from "express";
import {
    getUsageSettings,
    updateUsageSettings,
    getUsageFilters,
    getUsageOverview,
    clearUsageHistory
} from "../services/usage.service.js";

const router = express.Router();

router.get("/usage/settings", async (req, res) => {
    try {
        res.json(await getUsageSettings());
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.put("/usage/settings", async (req, res) => {
    try {
        const { master, metrics, retentionDays } = req.body || {};
        if (metrics && (typeof metrics !== "object" || Array.isArray(metrics))) {
            return res.status(400).json({ error: "metrics must be an object" });
        }
        res.json(await updateUsageSettings({ master, metrics, retentionDays }));
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

router.get("/usage/filters", async (req, res) => {
    try {
        res.json(await getUsageFilters());
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get("/usage/overview", async (req, res) => {
    try {
        const { range, from, to, provider, model, embeddingProvider, embeddingModel, server, tool } = req.query;
        res.json(await getUsageOverview({ range, from, to, provider, model, embeddingProvider, embeddingModel, server, tool }));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.delete("/usage", async (req, res) => {
    try {
        if (req.body?.confirm !== true) {
            return res.status(400).json({ error: "confirm: true is required" });
        }
        await clearUsageHistory();
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

export default router;
