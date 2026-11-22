import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { startChroma } from "./src/chroma.js";
import { registerApiRoutes } from "./src/routes/index.js";
import { initDb } from "./src/db/index.js";
import { initMcp } from "./src/mcp/manager.js";
import { resumeActiveRuns } from "./src/services/agent-runner.service.js";
import { startEmbeddingServerOnBoot } from "./src/services/embedding.service.js";
import { log } from "./src/logger.js";
import { getPort, authTokenDays } from "./src/config.js";
import { authMiddleware, createBootstrapToken } from "./src/auth.js";
import { startUsageCollector } from "./src/services/usage.service.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
const PORT = process.env.PORT || getPort("server");

// All routes and static assets sit behind auth. The browser only needs the
// token URL once — after that the cached session cookie keeps it signed in.

app.use(authMiddleware);
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

app.get("/", (req, res) => {
    res.sendFile(path.join(__dirname, "public/index/index.html"));
});

// Settings now lives in the single-page app. Keep the old URL as a bookmark-
// friendly redirect; the router reads `view`/`tab` on boot.
app.get("/settings", (req, res) => res.redirect("/?view=settings"));

registerApiRoutes(app);

// Launch the web server right away so the UI can be opened immediately —
// chroma, embeddings and MCP are not needed for the UI and start afterwards.
const BOOTSTRAP_TOKEN = createBootstrapToken();

log.info("server", "GRAM ONE");
log.info("server", `🚀 Listening on http://localhost:${PORT}`);
log.ok("server", `🔑 Open http://localhost:${PORT}/?token=${BOOTSTRAP_TOKEN} (creates a browser session valid for ${authTokenDays} day(s))`);
const server = app.listen(PORT);
server.on("error", (err) => {
    log.error("server", `Failed to bind port ${PORT}: ${err.message} (is another instance already running?)`);
    process.exit(1);
});

startChroma()
    .then(() => initDb())
    .then(() => startUsageCollector())
    .then(() => startEmbeddingServerOnBoot())  // self-hosted llama-server, before MCP indexing
    .then(() => initMcp())
    .then(() => resumeActiveRuns())
    .catch(err => {
        log.error("server", "Init failed");
        log.detail("server", err.stack || err.message);
    });
