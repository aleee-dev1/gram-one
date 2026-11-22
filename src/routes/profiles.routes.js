import express from "express";
import {
    createProfile,
    deleteProfile,
    getProfiles,
    updateProfile
} from "../db/profiles.repo.js";

const router = express.Router();

router.get("/profiles", async (req, res) => {
    try {
        const profiles = await getProfiles();
        res.json(profiles);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post("/profiles", async (req, res) => {
    try {
        const { name, systemPrompt } = req.body;
        if (!name || !systemPrompt) return res.status(400).json({ error: "Missing name or system prompt" });
        const id = await createProfile(name, systemPrompt);
        res.json({ id });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.put("/profiles/:id", async (req, res) => {
    try {
        const { name, systemPrompt } = req.body;
        if (!name || !systemPrompt) return res.status(400).json({ error: "Missing name or system prompt" });
        await updateProfile(req.params.id, name, systemPrompt);
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.delete("/profiles/:id", async (req, res) => {
    try {
        await deleteProfile(req.params.id);
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

export default router;
