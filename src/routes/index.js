import express from "express";
import configRoutes from "./config.routes.js";
import providerRoutes from "./providers.routes.js";
import profileRoutes from "./profiles.routes.js";
import mcpRoutes from "./mcp.routes.js";
import conversationRoutes from "./conversations.routes.js";
import searchRoutes from "./search.routes.js";
import embeddingRoutes from "./embeddings.routes.js";
import projectRoutes from "./projects.routes.js";
import toolPermissionRoutes from "./tool-permissions.routes.js";
import usageRoutes from "./usage.routes.js";

export function registerApiRoutes(app) {
    app.use("/api", configRoutes);
    app.use("/api", providerRoutes);
    app.use("/api", profileRoutes);
    app.use("/api", mcpRoutes);
    app.use("/api", conversationRoutes);
    app.use("/api", searchRoutes);
    app.use("/api/embeddings", embeddingRoutes);
    app.use("/api", projectRoutes);
    app.use("/api", toolPermissionRoutes);
    app.use("/api", usageRoutes);
}
