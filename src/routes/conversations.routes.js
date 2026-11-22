import express from "express";
import {
    createConversation,
    deleteConversation,
    getConversation,
    getConversations
} from "../db/conversations.repo.js";
import { getMessages, saveMessage } from "../db/messages.repo.js";
import {
    createRun,
    getActiveRunsForConversation,
    getEventsAfter,
    getLatestRunForConversation,
    getRun
} from "../db/agent-runs.repo.js";
import {
    answerRun,
    approveRun,
    startRun,
    stopRun
} from "../services/agent-runner.service.js";
import { migrateChatPermissions } from "../services/tool-permission.service.js";
import { log } from "../logger.js";

const router = express.Router();

router.get("/conversations", async (req, res) => {
    try {
        const { project_id } = req.query;
        const projectId = project_id ? parseInt(project_id, 10) : null;
        const convos = await getConversations(projectId);
        res.json(convos);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post("/conversations", async (req, res) => {
    try {
        const { profile_id, project_id, chat_scope_key } = req.body || {};
        const id = await createConversation(profile_id, project_id || null);
        // A brand-new chat may already have "this chat" grants set from the
        // MCP drawer. Transfer them from the temporary key to the real id.
        if (chat_scope_key) {
            await migrateChatPermissions(chat_scope_key, id, project_id || null);
        }
        res.json({ id });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.delete("/conversations/:id", async (req, res) => {
    try {
        // Stop any active agent run before removing the conversation, so its
        // next message save cannot hit the FK constraint on a deleted row.
        for (const run of await getActiveRunsForConversation(req.params.id)) {
            await stopRun(run.id);
        }
        await deleteConversation(req.params.id);
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get("/conversations/:id/messages", async (req, res) => {
    try {
        const msgs = await getMessages(req.params.id);
        res.json(msgs);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- Agent runs ---

/** The run id travels in the body; make sure the path's chat really owns it. */
async function ownedRun(req, runId) {
    if (!Number.isFinite(Number(runId))) return null;
    const run = await getRun(runId);
    if (!run || String(run.conversation_id) !== String(req.params.id)) return null;
    return run;
}

/** The latest run, so a reload can re-attach in one request. */
router.get("/conversations/:id/agent/state", async (req, res) => {
    try {
        const conv = await getConversation(req.params.id);
        if (!conv) return res.status(404).json({ error: "Conversation not found" });
        res.json({ run: await getLatestRunForConversation(conv.id) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/** Starts a durable run; execution continues in the background. */
router.post("/conversations/:id/agent/start", async (req, res) => {
    try {
        const { message, model } = req.body || {};
        if (!message?.trim()) return res.status(400).json({ error: "Empty message" });
        const conv = await getConversation(req.params.id);
        if (!conv) return res.status(404).json({ error: "Conversation not found" });
        if ((await getActiveRunsForConversation(conv.id)).length) {
            return res.status(409).json({ error: "A run is already active for this chat" });
        }

        await saveMessage(conv.id, "user", message.trim(), 0, 0);
        const runId = await createRun(conv.id, { model, goal: message.trim() });
        log.info("agent", `run ${runId} started (chat ${conv.id}, model ${model || "default"})`);
        startRun(runId);
        res.json({ runId });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * Replayable event stream. A reload reconnects with `after` set to the last
 * sequence the UI rendered; the run itself keeps going even with no client.
 */
router.get("/conversations/:id/agent/stream", async (req, res) => {
    try {
        const runId = Number(req.query.runId);
        const after = Math.max(0, Number(req.query.after) || 0);
        const run = await getRun(runId);
        if (!run || String(run.conversation_id) !== String(req.params.id)) {
            return res.status(404).json({ error: "Run not found" });
        }

        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("X-Accel-Buffering", "no");
        res.setHeader("Connection", "keep-alive");
        res.flushHeaders();

        let cursor = after;
        let closed = false;
        // Flatten the stored envelope: UI handlers consume the event payload
        // directly and only need `seq` (replay cursor) and `type` alongside it.
        const send = (ev) => res.write(
            `event: ${ev.type}\ndata: ${JSON.stringify({ ...(ev.payload || {}), seq: ev.seq, type: ev.type })}\n\n`
        );

        const TERMINAL_EVENTS = ["done", "error", "stopped"];
        let pumping = false;
        const pump = async () => {
            if (closed || pumping) return;
            pumping = true;
            try {
                const events = await getEventsAfter(runId, cursor);
                let sentTerminal = false;
                for (const ev of events) {
                    if (closed) break;
                    cursor = ev.seq;
                    send(ev);
                    if (TERMINAL_EVENTS.includes(ev.type)) sentTerminal = true;
                }
                const current = await getRun(runId);
                // Only close once the terminal *event* has been delivered.
                // Closing on status alone races with the runner appending that
                // event, leaving the browser in "streaming" state forever.
                const terminalStatus = !current || ["done", "error", "stopped"].includes(current.status);
                if (sentTerminal || (terminalStatus && events.length === 0)) {
                    closed = true;
                    clearInterval(timer);
                    res.end();
                }
            } catch (err) {
                log.warn("agent", `stream pump failed: ${err.message}`);
            } finally {
                pumping = false;
            }
        };

        const timer = setInterval(pump, 250);
        res.on("close", () => { closed = true; clearInterval(timer); });
        await pump();
    } catch (err) {
        if (!res.headersSent) res.status(500).json({ error: err.message });
        else res.end();
    }
});

router.post("/conversations/:id/agent/approve", async (req, res) => {
    try {
        if (!await ownedRun(req, req.body?.runId)) {
            return res.status(409).json({ ok: false, reason: "No matching run in this chat." });
        }
        const result = await approveRun(Number(req.body?.runId), {
            allow: req.body?.allow !== false,
            args: req.body?.args ?? null
        });
        res.status(result.ok ? 200 : 409).json(result);
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

router.post("/conversations/:id/agent/answer", async (req, res) => {
    try {
        if (!await ownedRun(req, req.body?.runId)) {
            return res.status(409).json({ ok: false, reason: "No matching run in this chat." });
        }
        const result = await answerRun(Number(req.body?.runId), req.body?.answer);
        res.status(result.ok ? 200 : 409).json(result);
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

router.post("/conversations/:id/agent/stop", async (req, res) => {
    try {
        if (!await ownedRun(req, req.body?.runId)) {
            return res.json({ ok: false, reason: "No matching run in this chat." });
        }
        res.json(await stopRun(Number(req.body?.runId)));
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

export default router;
