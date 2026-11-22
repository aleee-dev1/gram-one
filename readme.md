# Gram One

A self-hosted AI assistant platform: Node.js/Express backend, vanilla-JS single-page UI, and SQLite + ChromaDB for storage and retrieval. It is built to be extended — providers, tools, MCP servers and memory are separate modules rather than hard-coded paths.

See [worklog.md](worklog.md) for the chronological change history.

---

## Quick start

Requirements: Node.js 20+, npm, and the ChromaDB CLI on your `PATH` for semantic search (`pip install chromadb`). The app starts Chroma itself if it isn't already running.

```bash
git clone https://github.com/aleee-dev1/gram-one
cd gram-one
npm install
npm start
```

The console prints a URL like `http://localhost:3000/?token=...`. Open it once — the token is exchanged for an httpOnly browser session cookie, and the token is stripped from the URL. All routes and static assets sit behind this auth.

Useful scripts:

```bash
npm run dev      # node --watch server.js
npm run chroma   # start ChromaDB manually on the configured port
npm test         # 131 Tier 1 tests
```

---

## Configuration

`config.json` holds non-secret settings:

```json
{
  "ports": { "server": 3000, "chroma": 3001, "llama-server": 3002 },
  "auth_token_days": 7
}
```

Secrets are **never stored in the database**. Settings pages save only the *names* of environment variables, resolved from `process.env` at call time:

| Setting | Default env var | Used for |
| --- | --- | --- |
| Provider API key | e.g. `MISTRAL_API_KEY` | Chat completions, model listing, embeddings |
| Tavily | `TAVILY_API_KEY` | Web search and page extraction |
| Exa | `EXA_API_KEY` | Search fallback |
| You.com | `YOU_API_KEY` | Search fallback |
| MCP server auth / env | user-defined | Bearer tokens and per-server env allowlists |

Runtime state lives in `data/` (`main.db`, `chroma-db/`, `server.log`), which is gitignored along with `node_modules/` and `cookies.txt`.

---

## What it does

### Chats and projects

The sidebar has **Chats** and **Projects** tabs. A project is a name plus a directory path; its chats get the full tool set and a multi-step agent loop. A global chat (no project) gets only the web tools — `search` and `scrape` — and at most one tool call before the final answer. Projects also support custom instructions, a home-sandboxed directory picker, and browser-style chat tabs.

Every chat is named from its first message. Naming runs in the background and falls back to a deterministic title derived from the text when no model is available.

### Agent loop

There is no mode switch: every chat uses the same server-side loop. The model receives the goal, conversation and tools; emitted tool calls are executed and their results appended; the loop stops when the model answers without calling a tool. There is no plan JSON or step state machine, and a failed call is just a result the model can retry.

* A dedicated `agent__ask_user` tool pauses for a question with 2–4 options plus free-form input.
* Files already read or edited are kept as a full-text snapshot, so later turns can make exact-string edits without re-reading them.
* Runs are durable in SQLite (`agent_runs`, `agent_events`). A page reload re-attaches to the SSE stream and replays events from the last sequence seen; runs are resumed after a server restart and can be stopped.
* Tool calls are introduced in the transcript by a one-sentence intent derived from the model's own preamble.

### Tools and MCP

Native tools run in-process: filesystem (`read_file`, `edit_file`, `write_file`, `glob`, `grep`, …), web (`search`, `scrape`) and shell (`run`). Filesystem and shell tools are scoped to the active project's path — symlink escapes and paths above the root are refused.

External MCP servers run as stdio children or over URL (SSE with StreamableHTTP fallback). Built-in extended servers cover sysinfo, coder, SSH, network and apt; custom servers can be added from the MCP drawer. Each server receives only an allow-listed set of environment variables.

Tool descriptions are embedded and ranked per turn, so only the few most relevant tools are sent to the model. The selected set is sticky per conversation to keep the serialized tool block byte-stable for provider prefix caching. Native tools return a typed envelope (`success`, `kind`, `data`, `text`, `meta`) that drives one of eight UI renderers; external MCP results are always plain escaped text.

### Tool approval and permissions

Dangerous tools are gated. A tool runs only if the model emitted that exact call (name and arguments) and the user approved it; a one-time token in the SSE event must be echoed back, and approvals expire after 15 minutes. For tools you trust, the per-tool dropdown sets auto-execution to **ask every time**, **this chat**, **this project** or **all projects**; grants persist in SQLite. Be careful with **all projects** on shell, filesystem, apt or SSH tools.

### Memory and retrieval

Every user message is embedded once. That vector drives scoped retrieval and is stored on the message.

* **STM** — the last 24 messages are kept verbatim; older ones are compacted into a rolling summary in the background.
* **LTM-episodic** — relevant messages from other chats in the same scope (project chats see only their project; global chats see only global chats).
* **LTM-semantic** — the `agent__remember` tool saves durable facts, ranked by similarity with recency decay.

Retrieved context is appended as a tail on the last user message, keeping the system prompt byte-stable for provider caching. Changing the embedding model requires a one-time **Re-index**, available from Settings.

### Providers, models and performance

Any OpenAI-compatible endpoint works — cloud, local or self-hosted. Models are discovered via `/v1/models`; the Models picker supports an ordered fallback list, per-model req/min limits and manual context lengths. A provider 429 puts that model in a short cooldown and the next candidate is used.

Requests pass through a configurable global rate limit and reuse pooled keep-alive HTTP connections. Embeddings can be external (an OpenAI-compatible provider) or self-hosted via llama-server with `nomic-embed-text-v1.5`; the local server is started automatically on boot and before tool indexing.

### Usage dashboard

The **Usage** tab has a master switch plus seven independent collectors: uptime, LLM tokens, embedding tokens, activity, tool calls, storage and app status. Cards show time-bucketed series, breakdowns and totals, with all-time/daily/weekly/monthly/custom ranges and provider, model, server and tool filters. Recording is best-effort and never breaks a chat turn; toggles stop new data without deleting history, retention is configurable, and clearing requires confirmation. No prompts, message text, URLs or file paths are logged.

### Interface and search

Chat and settings share one page. The sidebar's bottom row opens tabbed settings panels (Profiles, Providers, Web, Embeddings, Usage); each panel loads lazily, the URL stays in sync for deep links (`/?view=settings&tab=providers`), and `/settings` redirects there. There is also a theme toggle, message search (keyword + semantic, with snippets), profiles (reusable system prompts) and a live token display in the chat header.

---

## Architecture

```
server.js                 Express app, auth, startup sequence
src/ai/                   Provider streaming, embeddings, llama-server, HTTP agent
src/services/             Chat/agent loop, tools, memory/RAG, usage, embeddings
src/mcp/                  Client registry, transports, env allowlists, server lifecycle
src/tools/                Native fs/web/shell tools and typed result envelopes
src/db/                   SQLite schema/repos + Chroma collection management
src/routes/               REST + SSE endpoints under /api
public/                   Single-page UI (chat) and settings modules
tests/                    Tier 1 suite (node:test + esmock + supertest)
```

The server binds its port immediately so the UI opens at once; Chroma, usage collection, embeddings and MCP initialization follow.

---

## Development

`npm test` runs the Tier 1 suite with Node's built-in test runner. It uses a per-process temporary SQLite file and a fake Chroma heartbeat, so no running Chroma, provider or MCP server is needed. Run it before and after changes to auth, tool dispatch, DB schema, the chat pipeline or API validation.

---

## Security notes

* API keys stay in environment variables — the database holds only their names.
* Access is protected by a per-boot bootstrap token and a long-lived httpOnly session cookie.
* Filesystem/shell tools are confined to the project directory; MCP servers get a minimal environment.
* Shell, filesystem, apt and SSH tools can cause irreversible damage. Keep them on "ask every time" unless you understand the grant you are making.

---

## License

MIT
