import express from "express";
import { addCustomServer, getMcpServers, getServerTools, removeCustomServer, setServerEnabled, updateServerEnv } from "../mcp/manager.js";

const router = express.Router();

router.get("/mcp-servers", async (req, res) => {
    try {
        const servers = await getMcpServers();
        res.json(servers);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get("/mcp-servers/:id/tools", async (req, res) => {
    try {
        const tools = await getServerTools(req.params.id);
        res.json(tools);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.put("/mcp-servers/:id/toggle", async (req, res) => {
    try {
        const { enabled } = req.body;
        const result = await setServerEnabled(req.params.id, !!enabled);
        res.json(result);
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

router.put("/mcp-servers/:id/env", async (req, res) => {
    try {
        const result = await updateServerEnv(req.params.id, req.body.env);
        res.json(result);
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

router.post("/mcp-servers/custom", async (req, res) => {
    try {
        const server = await addCustomServer(req.body);
        res.json({ ok: true, server });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

router.delete("/mcp-servers/custom/:id", async (req, res) => {
    try {
        await removeCustomServer(req.params.id);
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

export default router;
