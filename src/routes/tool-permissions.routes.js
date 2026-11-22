import express from "express";
import {
    resolveContext,
    getEffectiveLevels,
    setPermission,
    PermissionError
} from "../services/tool-permission.service.js";

const router = express.Router();

// Effective auto-execute levels for the current chat/project context. Any tool
// not present in `levels` defaults to "confirm" on the client.
router.get("/tool-permissions", async (req, res) => {
    try {
        const context = await resolveContext({
            conversation_id: req.query.conversation_id,
            project_id: req.query.project_id,
            chat_scope_key: req.query.chat_scope_key
        });
        res.json({
            levels: await getEffectiveLevels(context),
            context: { chatKey: context.chatKey, projectId: context.projectId }
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.put("/tool-permissions", async (req, res) => {
    try {
        res.json(await setPermission(req.body || {}));
    } catch (err) {
        if (err instanceof PermissionError) {
            return res.status(err.status).json({ error: err.message });
        }
        res.status(500).json({ error: err.message });
    }
});

export default router;
