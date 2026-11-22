# Gram One — Worklog

Reverse-chronological: the newest work is at the top, the earliest work at the bottom.

This log is reconstructed from the current codebase and the milestones remembered by the
author — there was no git history or work log before it was written. Each entry has a
commit-message-style title followed by a short description of what changed and why.

---

## 58. Restore chat title generation in the agent loop

The single-step chat turn used to name each chat from its first message; that call was lost when every chat moved to the agent loop, leaving all chats as "New Conversation". Added a background title service that names a chat once from its first message via the model (with a deterministic text fallback when no provider is available), persists it through `updateConversationTitle`, and streams a `title` event so the header, sidebar list and project tabs update live.

## 57. Add a fine-grained usage dashboard

Added a dedicated Usage section with a master switch plus seven independently toggleable collectors: uptime, LLM tokens, embedding tokens, activity, tool calls, storage and app status. Each card shows time-bucketed series, breakdowns and totals backed by new `usage_tokens`, `usage_tool_calls`, `usage_samples` and `uptime_sessions` tables.

## 56. Add usage ranges, filters and charts

Usage can be viewed over all time, daily, weekly, monthly or a custom range, and filtered by provider, model, embedding model, MCP server and tool. The frontend renders a card grid with sparkline-style charts, live component status and a refresh/clear toolbar; aggregation is done in `usage.repo.js`.

## 55. Keep usage recording best-effort

All recorders are guarded, fire-and-forget calls so a failure in usage logging can never break a chat turn, tool call or embedding request. Toggles gate *recording*, not display — old history stays visible — and retention pruning plus an explicit confirm dialog protect the data.

## 54. Add a Tier 1 test suite

Added a 79-test suite using Node's built-in test runner, `esmock` and `supertest`. It runs against a per-process temporary SQLite file with a faked Chroma heartbeat, covering auth, tool dispatch, DB schema, the SSE chat contract, web-search fallbacks and the HTTP validation matrix.

## 53. Add per-turn latency diagnostics

Introduced `TurnTimer`, which records named spans — history reads, embedding, RAG, tool ranking, user-message save, prompt build, total pre-model time and provider time-to-first-token — to profile where a chat turn spends its time.

## 52. Keep memory injection prefix-cache stable

Retrieved memory is appended as a tail on the last user message rather than baked into the system prompt. The system prompt therefore stays byte-stable across turns, letting providers reuse their cached prompt prefix.

## 51. Add scoped RAG across chats

Episodic retrieval searches Chroma filtered to the current scope — project chats only see other chats of that project, global chats only see other global chats — and re-checks scope in SQLite after candidates come back. Existing vectors needed a one-time re-index to gain `project_id` metadata.

## 50. Add layered memory (STM + LTM)

Added a 24-message short-term window, a background rolling summary of older messages, scope-limited long-term episodic retrieval from other chats, and long-term semantic facts ranked with cosine similarity and a 30-day recency decay. Every user message is embedded once and that vector drives retrieval and is stored on the message.

## 49. Limit global chats to a single tool call

Chats without a project get only the native web tools (`search`/`scrape`) and may make at most one tool call; the next turn is forced to be the final answer. Project chats keep the full tool set and a multi-step loop.

## 48. Generate intent lines from the model preamble

Each tool call is introduced in the transcript by a one-sentence, present-progressive intent derived from the model's own reasoning ("Reading server.js to handle the new student fields"), falling back to a verb-plus-target description. Preamble text is not emitted as a separate chat message.

## 47. Keep full file snapshots for edit continuity

The agent reconstructs a snapshot of files already read or edited from the conversation history and updates it as it writes. Later turns can then make exact-string `edit_file` calls without re-reading files, and a `<previous_work>` block shows the changes already made.

## 46. Add `ask_user` and `remember` tools

A dedicated `agent__ask_user` tool pauses a run for a question with 2–4 options plus a free-form answer. A companion `agent__remember` tool saves a durable fact into the active memory scope, embedded for later retrieval.

## 45. Add per-tool auto-execute permissions

Tool cards and the MCP drawer gained a dropdown with four levels: ask every time, allow for this chat, allow for this project, allow for all projects. Exactly one grant per tool is stored in `tool_permissions`; new chats use a temporary key that migrates to the real conversation id on first message.

## 44. Gate tool execution behind approval

Tool calls are only executed if the model emitted that exact name and arguments in the active turn and the user approved it. A one-time token in the SSE `tool_calls` event must be echoed back by the UI; direct `POST /execute_tool` calls without a valid pending approval are refused. Approvals expire after 15 minutes.

## 43. Make agent runs durable and resumable

Runs and their event logs live in `agent_runs` and `agent_events`, so a run outlives the HTTP request and any page reload — reopening a chat re-attaches to the SSE stream and replays events from the last sequence the UI saw. Runs are re-adopted on server restart and can be stopped explicitly.

## 42. Replace the single-step chat with an agent loop

Removed the old plan/state-machine chat flow. Every chat now uses one simple server-side loop: call the model with the goal, conversation and tools; execute any emitted tool calls; append their results; repeat until the model answers without calling a tool. A failed call is just a result the model can retry on its own.

## 41. Detect embedding model changes

Stored config now tracks which model and dimensions the existing vectors were indexed with and compares them to the current config. Switching models keeps old vectors but excludes mismatched-dimension ones from ranking, exposes a "model changed" banner, and lets the user switch back or re-index.

## 40. Add full re-index with progress

Added a background re-index that re-embeds every stored message and every tool description with the current model, purges stale same-dimension vectors, and records the new `indexed_with` marker. The settings UI polls a live progress endpoint showing counts and the current item.

## 39. Add external embedding provider support

Added a "Test & Save" path that validates an OpenAI-compatible `/v1/embeddings` endpoint on a configured provider, retries briefly on 429, records the vector dimension and saves the model. Switching away from self-host stops the local llama-server.

## 38. Add self-hosted embedding management

Added llama-server lifecycle management: spawn with `--embeddings --pooling mean`, wait for health, reuse a healthy existing instance, clean up orphans from crashed runs, and stop on shutdown. The saved setup auto-starts on boot before MCP indexing, and nomic instruct prefixes are applied to documents and queries.

## 37. Add a message search modal

Added debounced keyword plus semantic search across every user and assistant message. Cosine similarity is combined with an exact-keyword boost and results are shown with highlighted snippets; without an embedding model it degrades gracefully to keyword-only search.

## 36. Redesign the UI as a single page

Consolidated the separate settings page into the main app. The Settings button expands into tabbed panels (Profiles, Providers, Web, Embeddings, Usage), each module loaded lazily on first use. Switching tabs swaps only the main content; the URL stays in sync for deep links and Back/Forward, and `/settings` redirects to the new view.

## 35. Add project instructions and a folder picker

Projects gained editable custom instructions injected into the agent's system prompt and a "Browse" picker that lists only subdirectories under the user's home, rejecting symlinks that escape it. Project paths are unique and protected from duplicate creation.

## 34. Keep web search available in global chats

Global chats have no MCP or filesystem access, so the native `search` and `scrape` tools were made the sole exception — always exposed to chats without a project, through a dedicated gate in the tool service.

## 33. Scope filesystem tools to the project path

Every native filesystem call is resolved against the active project's set path and checked both lexically and after `realpath`, so absolute paths inside the project work but symlink escapes and anything above the root are refused. Destructive tools additionally refuse to operate on the root itself, and reads/greps are capped so a single call cannot flood the model context.

## 32. Introduce projects

Added a `projects` table and a `project_id` on conversations, with Chats/Projects tabs in the sidebar and per-project chat lists. Projects exist because MCP and filesystem tools need a directory to run in, while ordinary chats still need web access.

## 31. Split logging into console and file channels

Structured logging now shows only minimal coloured status lines in the console while `data/server.log` receives the full verbose output — request payloads, tool results, tool ranking, subprocess output and stacks — with timestamps.

## 30. Lock the app behind bootstrap and session auth

Every route and static asset now sits behind authentication. Each boot prints a fresh one-time bootstrap URL; opening it exchanges the token for a long-lived httpOnly session cookie. Tokens use timing-safe comparison, are persisted in `auth_tokens`, and survive restarts.

## 29. Add a global request queue and keep-alive HTTP pool

Added a token-bucket style request queue driven by a configurable messages-per-minute limit, admitting requests immediately when capacity exists and sleeping exactly until a slot frees otherwise. Outgoing provider and embedding calls reuse pooled undici keep-alive connections to avoid a new handshake per turn.

## 28. Add multi-model fallback and per-model limits

Model selection became an ordered list of candidates with optional per-model req/min limits and context lengths. A provider 429 puts a model in a 60-second cooldown and the next candidate is tried; an explicitly chosen model still takes priority for the very next turn.

## 27. Add multi-provider management UI

Added providers and provider-models tables plus a settings UI to add/edit providers, fetch their model lists from `/v1/models` and enable individual models. Context-window sizes are captured from the various field names providers report. Models are listed from the DB so the picker needs no network round-trip.

## 26. Store API keys as environment variable names

Removed plaintext key columns from the config table. The database now stores only the *names* of environment variables holding provider, web-search and MCP auth keys, resolved from `process.env` at call time, so no secret ever reaches SQLite.

## 25. Add Tavily Extract page scraping

Added a `scrape` tool using Tavily Extract with markdown output, URL validation, length caps and optional query-based chunk reranking for focused summaries. Failures reported as HTTP 200 are detected via `failed_results`.

## 24. Add web search with provider fallback

Replaced the old DuckDuckGo/SearxNG path with a Tavily → Exa → You chain, each with its own env-var name and result normalizer. A missing key, quota error or empty result set transparently moves to the next provider.

## 23. Add structured tool output envelopes

Native tools now return a typed `{ success, kind, data, text, meta }` envelope whose `data` drives one of eight UI renderers — code, status, list, key/value, grep matches, terminal, search and article — while `text` is the compact channel replayed to the model. External MCP tools are always forced to plain escaped text.

## 22. Index native tools alongside MCP tools

Native definitions are hashed and embedded into the same `mcp_tools` table with `server_name = "native"`, so the existing embedding, ranking and caching pipeline applies unchanged. A hash match skips re-indexing; forced re-index is available after embedding changes.

## 21. Extract native tools in-process

Replaced the legacy fs/web/shell stdio servers with plain in-process tool modules. Discovery and execution became direct JS registry lookups instead of `listTools`/`callTool` transport calls, eliminating subprocess overhead.

## 20. Add custom MCP servers from the UI

Added an MCP drawer action to add or remove custom servers from the browser, persisted in `custom_mcp_servers`. Stdio servers accept a command and args; URL servers accept an endpoint and an auth env-var name, and new servers are connected and indexed immediately.

## 19. Support URL-based MCP servers

Added SSE transport with StreamableHTTP fallback for remote MCP servers, with an optional bearer token resolved from an environment variable at connect time. The token value is never persisted, only the variable name.

## 18. Add per-server environment allowlists

Spawned MCP servers no longer inherit the whole parent environment. A validated, comma-separated list of variable names plus a minimal OS baseline is passed at spawn; updating the allowlist restarts a running server so the change applies immediately.

## 17. Split the MCP subsystem into focused modules

Broke the monolithic manager into a thin facade re-exporting `registry.js` (connected clients, tool access), `env.js` (allowlists), `transports.js` (stdio/URL connections), `tools.js` (indexing) and `servers.js` (lifecycle), keeping existing import paths working.

## 16. Make the serialized tool block prefix-cache stable

Tool parameters are recursively serialized with sorted keys and a fixed object key order so the encoded tool block is byte-identical between turns. Sticky per-conversation tool sets are persisted in `conversation_tools` and only ever grow, which keeps provider-side prompt caching effective across restarts.

## 15. Rank tools by embedding similarity

Added an in-memory cache of L2-normalized tool vectors ranked by plain dot product against the query embedding. A similarity floor prefers genuinely relevant tools but falls back to the best matches so a project chat is never left with no tools to call.

## 14. Integrate ChromaDB as the vector store

Added managed Chroma startup with heartbeat checks, external-instance reuse and orphan cleanup. Collections use cosine space and dimension-aware names, and a no-op embedding function prevents the SDK from falling back to its default embedder.

## 13. Index MCP tool descriptions with embeddings

Tool names and descriptions are embedded and stored in `mcp_tools` so only relevant tools need to be sent to the model — the fix for tool sets growing too large to pass wholesale. A shasum of the server source skips re-indexing when nothing changed, and a 15-second timeout guards `listTools`.

## 12. Persist MCP server metadata and enable toggles

Added `mcp_servers_meta` with enable flags and tool hashes. Only enabled servers spawn at boot (unseen ones default to enabled), and toggling a server applies live by disconnecting or starting it and refreshing the tool cache.

## 11. Normalize and persist tool results

Raw MCP responses are unwrapped into a minimal `{ success, content }` shape — handling standard content arrays, custom JSON envelopes and error flags — and saved as tool messages so the model receives clean context regardless of the server's output format.

## 10. Namespace tools from different servers

MCP tools are exposed to the model as `server__tool` to avoid name collisions across servers, and a shared client registry handles lookup and execution.

## 9. Add MCP server support with tool calling

Connected external MCP servers over stdio, listed their tools as OpenAI-compatible function definitions and executed calls requested by the model, feeding results back into the conversation.

## 8. Load and enable models from the provider API

Added provider model discovery and an enabled flag per model, so the chat composer only offers models that were explicitly enabled and belong to a configured provider.

## 7. Move provider settings into SQLite

Replaced the single hard-coded base URL/API key in `config.json` with a `config` table, seeding a default provider row and later adding web-search and rate-limit fields through migrations.

## 6. Stream chat completions token by token

Chat responses are streamed from the provider over SSE, yielding text deltas as they arrive plus a final usage chunk with prompt, completion and cached-token counts. Aborts cancel the provider request cleanly.

## 5. Persist conversation history

Conversations and messages are stored with roles, tool-call metadata and timestamps, with a list in the sidebar, selection, deletion and restoration of the last open chat on reload.

## 4. Add reusable profiles (system prompts)

Added profiles as reusable system prompts that reshape personality, style and tool behaviour. A default profile is seeded and a dropdown lets the user switch the assistant's behaviour without changing models.

## 3. Show live input/output token usage

Prompt and completion token counts are saved on every message and displayed in the chat header, giving per-turn input/output usage as the app's first cost-visibility feature.

## 2. Ship the first single-provider chatbot

The first working version: one configurable OpenAI-compatible provider, a vanilla-JS chat interface and a request/response loop with token accounting.

## 1. Initialize the Express server and SQLite foundation

Bootstrapped the project with an Express server serving static assets and an API router, plus a SQLite layer using WAL mode, foreign keys and a migration-friendly table pattern that later features build on.
