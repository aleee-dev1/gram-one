import express from "express";
import {
    getEmbeddingStatus, testSelfHost, testExternal,
    getReindexSummary, startReindex, getReindexProgress
} from "../services/embedding.service.js";

const router = express.Router();

// Current embedding config + live status of the self-hosted server
router.get("/", async (req, res) => {
    try {
        res.json(await getEmbeddingStatus());
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Validate + save the self-hosted (llama.cpp) setup. Spawns llama-server and
// only saves the preference if a real embedding request succeeds.
router.post("/selfhost", async (req, res) => {
    try {
        const result = await testSelfHost(req.body || {});
        res.json(result);
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// Validate + save the external provider/model setup.
router.post("/external", async (req, res) => {
    try {
        const result = await testExternal(req.body || {});
        res.json(result);
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// What a full re-index would process (item counts + indexed-with info)
router.get("/reindex/summary", async (req, res) => {
    try {
        res.json(await getReindexSummary());
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Kick off a full re-index in the background; poll GET /reindex/progress
router.post("/reindex", async (req, res) => {
    try {
        res.json(await startReindex());
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Live progress of the running (or last) re-index
router.get("/reindex/progress", async (req, res) => {
    res.json(getReindexProgress());
});

export default router;
