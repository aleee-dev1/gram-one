import express from "express";
import { searchMessages } from "../services/search.service.js";

const router = express.Router();

// GET /api/search?q=... — keyword/semantic message search, top results.
router.get("/search", async (req, res) => {
    try {
        const q = String(req.query.q || "");
        if (!q.trim()) return res.json({ results: [] });
        const results = await searchMessages(q, 10);
        res.json({ results });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

export default router;
