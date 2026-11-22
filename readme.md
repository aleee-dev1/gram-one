# Gram One

A lightweight, modular AI assistant platform built with Node.js.

Gram One is designed around a simple idea: an assistant should be easy to run, easy to extend, and capable of growing with your needs. Instead of being a monolithic application, every part of Gram One is built to be modular, allowing new capabilities, integrations, and workflows to be added over time.

Whether you're connecting multiple LLM providers, integrating MCP servers, experimenting with retrieval systems, or building custom agent workflows, Gram One provides a clean foundation to build on.

---

## Features

### Multi-Provider Model Support

Use models from virtually any provider by configuring the backend you prefer.

* OpenAI-compatible APIs
* Local models
* Self-hosted providers
* Cloud providers
* Easily extendable provider architecture

---

### Profiles (System Prompts)

Profiles are reusable system prompts that define how the assistant behaves.

Profiles can dramatically alter:

* Personality
* Expertise
* Response style
* Tool usage
* Workflow behavior

Switching profiles effectively creates a completely different assistant experience without changing models.

---

### Persistent Chat History

All conversations are stored and can be revisited later.

* Conversation persistence
* Historical context access
* Foundation for future memory systems

---

### MCP Server Support

Gram One works with MCP servers and can leverage tools exposed through them.

Compatible with:

https://github.com/aleee-dev1/mcp-servers

The architecture is designed to remain flexible and should work with other MCP servers as well.

MCP Servers are embedded and saved in Databse and are dynamically injected with prompts with RAG

---

### Live Token Usage

Monitor token usage in real time while chatting.

Useful for:

* Cost tracking
* Prompt optimization
* Model comparison
* Development workflows

---

### Modular Architecture

The entire project is built around extensibility.

Current capabilities are only the starting point.

New systems can be added without redesigning the application:

* Additional providers
* Advanced memory systems
* Agent workflows
* Tool ecosystems
* Automation pipelines
* Custom integrations
* New UI components

---

## Philosophy

Gram One is not trying to be a fixed AI application.

It is a foundation for building assistants.

Every component is designed with future expansion in mind, allowing the project to evolve from a lightweight chat interface into a highly capable assistant platform without requiring major architectural changes.

---

## Planned Directions

Potential future expansions include:

* Full Long-term Memory System
* Agent Loops
* Advanced Context Management
* Presistent Terminal MCP
* File & Photo upload support
* Improved Retrieval System
* Polished profile UI
* Conversation Params UI

The goal is to keep the core lightweight while allowing capabilities to scale as needed.

---

## Technology

* Node.js with Express as Backend Server
* Vanilla CSS (custom design-token system) for the frontend UI
* SQLite as Database for Data Storage and Retrieval-Augmented Generation
* Tavily for Scraping Content from Webpages
* Extendable MCP Servers (Model Context Protocol)
* Modular provider architecture

---

## Getting Started

```bash
git clone https://github.com/aleee-dev1/gram-one

cd gram-one

npm install

npm start
```

Configure your preferred model provider and start chatting.

---

## Testing

```bash
npm test
```

The Tier 1 suite (79 tests) uses Node's built-in test runner. It requires no
running Chroma, provider or MCP server: `tests/setup.js` points SQLite at a
per-process temp file and fakes the Chroma heartbeat. `esmock` isolates service
dependencies and `supertest` exercises the Express API. Run `npm test` before
and after changes to auth, tool dispatch, DB schema, the chat pipeline or API
validation.

Coverage includes pure helpers, auth/session security, filesystem path
containment, env-var allowlists, shell/executable tool gating, DB schema and
CRUD, the SSE/chat-turn contract, web-search fallbacks, and the HTTP validation
matrix.

---

## Interface

The chat and settings views are one page. The **Settings** button at the bottom
of the sidebar expands into four section tabs (Profiles, Providers, Web,
Embeddings) instead of navigating away. Switching sections only swaps the main
content area — no reload — and each section's module is loaded lazily on first
use. The URL stays in sync for deep links and browser Back/Forward
(`/?view=settings&tab=providers`); the old `/settings` URL redirects there.

---

## Agent loop (all chats)

There is no mode switch: every chat uses the same server-side loop. The model
receives the goal, the conversation and its tools; if it emits tool calls they
are executed and their results appended to the conversation, then the model is
called again. It decides when it is done by answering without calling a tool.
There is no upfront JSON plan or per-step state machine. A failed tool call is
simply a result the model sees and can retry on its own. A dedicated "ask the
user" tool pauses the run for a question with 2-4 options plus a free-form
answer. A tool without an auto-execute grant pauses the run until you Allow or
Deny it (arguments can be edited before allowing).

* **Project chats** get the full tool set and a multi-step loop.
* **Global chats** get only the web tools (`search`/`scrape`) and at most **one**
  tool call; the next turn is the final answer. For example, "find X on the web"
  results in one search/scrape call followed by an answer built from its output.

The transcript looks the same as a normal chat: each tool call is introduced by
a one-sentence intent ("Reading server.js to handle the new student fields")
taken from the model's own reasoning, followed by the same tool-call blocks used
throughout the app. The final answer streams token by token into its own
message. There is no plan card, progress line, or agent-specific output panel.
Project chats show the agent icon in messages; global chats show the assistant
icon.

Already-read files are kept as a full-text snapshot in the agent context, so a
later turn (or a later run in the same chat) can edit them using exact strings
without re-reading them. When the agent edits a file, the snapshot is updated
for its next turn.

Runs and their event logs live in SQLite (`agent_runs`, `agent_events`), so the
run continues through a page reload — reopening the chat re-attaches to the
stream and replays events from the last sequence the UI saw. Stopping a run
cancels it.

## Memory and RAG

Every user message is embedded once. That vector drives retrieval and is stored
on the message itself so future chats can find it.

* **STM** — the current chat's last 24 messages are kept verbatim (tool
  calls/results are never split). Older messages are compacted into a rolling
  summary in the background.
* **LTM-episodic** — each run retrieves relevant messages from *other* chats in
  the same scope: project chats only see other chats of that project, global
  chats only see other global chats. Scope is enforced again in SQLite after
  Chroma returns candidates.
* **LTM-semantic** — the agent can call the `agent__remember` tool to save a
  durable fact in the active scope. Facts are embedded and ranked with a
  recency decay.

Retrieved memory is injected as a tail on the last user message, so the system
prompt stays byte-stable for provider prefix caching. A one-time **Re-index**
from Settings is needed after upgrading, to add project scope to existing
Chroma message metadata.

---

## Ports

All service ports live in `config.json`:

```json
{
    "ports": {
        "server": 3000,
        "chroma": 3001,
        "llama-server": 3002
    }
}
```

## Project Status

Active development.

New features and modules are added incrementally while maintaining a lightweight core architecture.

---

## Caution
Some MCP servers like apt-mcp, ssh-mcp, shell-mcp can do irreversible system damage, that is why each tool call needs approval, please be caucious and check params before running a tool.

Tool execution is gated server-side: a tool only runs if the model emitted that
exact call (name and arguments) in the active turn and the user approved it via
the Allow button. The SSE `tool_calls` event carries a one-time approval token
that the UI must echo back; direct `POST /api/conversations/:id/execute_tool`
calls without a valid pending approval are refused with 403. Approval records are
in-memory and expire after 15 minutes, so a page reload mid-turn requires the
model to re-emit the call.

### Tool auto-execute permissions

Every tool has a dropdown — on the tool-call card and in the MCP drawer's tool
list — that controls when it may run without the Allow click:

* **Ask every time** (default) — every call needs confirmation.
* **Allow for this chat** — auto-run in the open conversation. If the chat has
  not been created yet, the grant is stored under a temporary key and moved to
  the real conversation on the first message.
* **Allow for this project** — auto-run in every chat of the active project.
* **Allow for all projects** — auto-run everywhere.

Native tools return a typed envelope — `{ success, kind, data, text, meta }`.
`data` drives one of eight UI renderers (code, status, list, key/value, grep
matches, terminal, search, article); `text` is the compact channel replayed to
the model instead of the full JSON. External MCP tools always fall back to
plain, escaped text — they cannot request a renderer or inject markup. Existing
tool messages without an envelope still render as text.

Exactly one level is active per tool; picking a new one replaces the old. Grants
persist in the `tool_permissions` SQLite table. Auto-executed calls are still
shown in the chat as an "Auto-allowed" card, and the model turn continues on its
own once they finish. Be especially careful with **Allow for all projects** on
shell, filesystem, apt or SSH tools — it removes the confirmation for every
future call.

---

## License

MIT

