import { Agent } from "undici";

/**
 * Shared keep-alive agent for outgoing HTTP calls the app makes itself
 * (provider chat completions, embeddings). Reusing pooled TCP/TLS
 * connections avoids a fresh handshake per turn, which otherwise adds
 * tens of ms of latency before the first byte (plan §6).
 *
 * Chroma traffic goes through the chromadb SDK, which owns its own fetch
 * calls; it cannot take a dispatcher without patching the client, so it is
 * left out of scope here.
 */
export const keepAliveAgent = new Agent({
    // How long an idle connection stays in the pool before being closed.
    keepAliveTimeout: 10_000,
    // Hard cap; clamped down by the server's own keep-alive hint header.
    keepAliveMaxTimeout: 60_000,
    connections: 64
});
