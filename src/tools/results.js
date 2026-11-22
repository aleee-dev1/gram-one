// Typed output envelopes for native tools.
//
// Native handlers keep returning their original payload (text, object, array,
// or the shell's { success, content } shape). This module maps that payload to
// a renderer hint the UI understands, plus a compact `text` channel used for
// the LLM's context. External MCP tools never get a hint — they are forced to
// plain text by tool.service, which is the safe default.

export const TYPED_RESULT = Symbol("typedToolResult");

function compact(value) {
    if (typeof value === "string") return value;
    if (value == null) return "";
    return JSON.stringify(value);
}

function textLines(lines) {
    return lines.filter(Boolean).join("\n");
}

function iso(value) {
    try { return new Date(value).toISOString(); } catch { return String(value); }
}

function humanSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const STATUS_TOOLS = new Set([
    "write_file", "append_file", "edit_file", "delete_file", "move_file",
    "copy_file", "create_directory", "delete_directory"
]);

/**
 * @param {string} toolName  raw native tool name (no "native__" prefix)
 * @param {any} raw          payload returned by the handler
 * @param {object} args      the call's arguments (used for data annotations)
 * @param {boolean} success
 * @returns {{kind:string, data:any, text:string, meta:object}}
 */
export function describeNative(toolName, raw, args = {}, success = true) {
    let descriptor;

    if (toolName === "read_file") {
        descriptor = {
            kind: "code",
            data: {
                path: args.path || "",
                text: compact(raw),
                truncated: typeof raw === "string" && raw.includes("Use offset")
            },
            text: compact(raw)
        };
    } else if (STATUS_TOOLS.has(toolName)) {
        descriptor = {
            kind: "status",
            data: { message: compact(raw), path: args.path || "", source: args.source || "", destination: args.destination || "" },
            text: compact(raw)
        };
    } else if (toolName === "list_directory") {
        const entries = Array.isArray(raw) ? raw : [];
        descriptor = {
            kind: "list",
            data: { path: args.path || "", entries },
            text: textLines(entries.map(e => `${e.name}${e.type === "directory" ? "/" : ""}`)) || "(empty)"
        };
    } else if (toolName === "search_files" || toolName === "glob") {
        const paths = Array.isArray(raw) ? raw : [];
        descriptor = {
            kind: "list",
            data: { pattern: args.pattern || "", directory: args.directory || "", entries: paths },
            text: textLines(paths) || compact(raw)
        };
    } else if (toolName === "stat") {
        const s = raw && typeof raw === "object" ? raw : {};
        descriptor = {
            kind: "keyvalue",
            data: s,
            text: [
                `size=${s.size}`, `isFile=${s.isFile}`, `isDirectory=${s.isDirectory}`,
                `created=${iso(s.created)}`, `modified=${iso(s.modified)}`,
                `accessed=${iso(s.accessed)}`, `mode=${s.mode}`
            ].filter(v => !v.endsWith("undefined")).join(" "),
            meta: { humanSize: humanSize(Number(s.size) || 0) }
        };
    } else if (toolName === "grep") {
        if (typeof raw === "string") {
            descriptor = { kind: "matches", data: { pattern: args.pattern || "", matches: [], truncated: false }, text: raw };
        } else {
            const r = raw || {};
            descriptor = {
                kind: "matches",
                data: { pattern: args.pattern || "", matches: r.matches || [], truncated: !!r.truncated },
                text: textLines((r.matches || []).flatMap(m =>
                    (m.hits || []).map(h => `${m.file}:${h.line}: ${String(h.text).trim()}`))) || "No matches" + (r.truncated ? "\n[... truncated]" : "")
            };
        }
    } else if (toolName === "run") {
        const t = (raw && typeof raw === "object" && "exitCode" in raw) ? raw : {};
        descriptor = {
            kind: "terminal",
            data: { exitCode: t.exitCode ?? (success ? 0 : 1), stdout: t.stdout || "", stderr: t.stderr || "" },
            text: `exit=${t.exitCode ?? (success ? 0 : 1)}\nstdout:\n${t.stdout || ""}\nstderr:\n${t.stderr || ""}`,
            meta: { exitCode: t.exitCode ?? (success ? 0 : 1) }
        };
    } else if (toolName === "search") {
        const r = raw && typeof raw === "object" ? raw : {};
        const results = Array.isArray(r.results) ? r.results : [];
        descriptor = {
            kind: "search",
            data: { source: r.source || "", results },
            text: textLines(results.map(x => `${x.title || ""} — ${x.url || ""} — ${x.snippet || ""}`)) || "No results"
        };
    } else if (toolName === "scrape") {
        const r = raw && typeof raw === "object" ? raw : { content: compact(raw) };
        descriptor = {
            kind: "article",
            data: { url: r.url || args.url || "", query: r.query || null, content: r.content || "" },
            text: r.content || ""
        };
    } else {
        descriptor = { kind: "text", data: raw, text: compact(raw) };
    }

    return { ...descriptor, meta: { ...(descriptor.meta || {}), tool: toolName } };
}

/** Wrap a descriptor into the stored/returned tool result envelope. */
export function typedEnvelope(descriptor, success = true) {
    return {
        [TYPED_RESULT]: true,
        success,
        kind: descriptor.kind,
        data: descriptor.data,
        text: descriptor.text,
        meta: descriptor.meta || {}
    };
}
