import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildServerEnv } from "./env.js";
import { log } from "../logger.js";

// ── transports ───────────────────────────────────────────────────────────────
// Pure connection helpers: connect and return a client. Registering it in the
// shared registry is the caller's job.

function newClient() {
    return new Client(
        { name: "gram-one", version: "1.0.0" },
        { capabilities: {} }
    );
}

export async function connectStdio(name, command, args, allowedEnv = []) {
    const transport = new StdioClientTransport({
        command,
        args,
        env: buildServerEnv(allowedEnv)
    });

    const client = newClient();
    await client.connect(transport);

    log.detail("mcp", `Loaded MCP server: ${name}`);
    return client;
}

// Connects over HTTP (SSE first, then StreamableHTTP). An optional bearer
// token is sent with every request — the caller resolves it from process.env,
// it is never persisted.
export async function connectUrl(name, urlStr, authToken) {
    const url = new URL(urlStr);
    const requestInit = authToken ? { headers: { Authorization: `Bearer ${authToken}` } } : undefined;

    let sseErrMessage = "";
    try {
        const client = newClient();
        const sseTransport = new SSEClientTransport(url, requestInit ? { requestInit } : undefined);
        await client.connect(sseTransport);
        log.detail("mcp", `Loaded URL (SSE) MCP server: ${name}`);
        return client;
    } catch (err) {
        sseErrMessage = err.message;
        log.detail("mcp", `SSE transport failed for ${name} (${err.message}), falling back to StreamableHTTP...`);
    }

    try {
        const client = newClient();
        const httpTransport = new StreamableHTTPClientTransport(url, requestInit ? { requestInit } : undefined);
        await client.connect(httpTransport);
        log.detail("mcp", `Loaded URL (StreamableHTTP) MCP server: ${name}`);
        return client;
    } catch (httpErr) {
        throw new Error(`Connection failed (SSE: ${sseErrMessage} | StreamableHTTP: ${httpErr.message})`);
    }
}
