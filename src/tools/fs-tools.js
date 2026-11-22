// ── native filesystem tools ──────────────────────────────────────────────────
// In-process replacements for the legacy fs-mcp stdio server. Every call is
// scoped to the CURRENT PROJECT's set path — passed per call through the
// native registry context — and can never resolve above it. Absolute paths
// inside the project are accepted (the model sees "Working directory" in its
// prompt); anything outside — including symlink escapes — is refused.
//
// Handlers return the raw content payload; the native registry wraps it as
// { success: true, content }. Errors are thrown — the registry turns them
// into { success: false, content: message } for the LLM.

import fsp from "fs/promises";
import path from "path";

// Hard caps so a single call can never blow the LLM context.
const MAX_READ_LINES = 2000;
const MAX_GREP_MATCHES = 200;
const MAX_GREP_FILE_BYTES = 1024 * 1024;

// Directory names never worth searching (dependencies, VCS internals).
const SKIP_DIRS = new Set(["node_modules", ".git"]);

// ── path containment ─────────────────────────────────────────────────────────

// The project's set path is the trust boundary. Without it (no project or
// path not set) filesystem tools are refused outright.
async function projectRoot(ctx) {
    const root = ctx?.projectPath;
    if (!root) throw new Error("No project path is set for this chat — filesystem tools are only available in project chats with a configured path.");
    return fsp.realpath(root);
}

function assertWithin(root, p) {
    if (p !== root && !p.startsWith(root + path.sep)) {
        throw new Error(`Access denied: path is outside the project directory (${root})`);
    }
}

// Realpath of the deepest existing ancestor + the remaining suffix. Lets the
// model reference files that don't exist yet (write_file, mkdir) while still
// blocking symlink escapes on the existing part of the path.
async function realpathUpTo(abs) {
    let suffix = "";
    let cur = abs;
    for (;;) {
        try {
            return path.join(await fsp.realpath(cur), suffix);
        } catch (e) {
            if (e.code !== "ENOENT") throw e;
            const parent = path.dirname(cur);
            if (parent === cur) return abs;
            suffix = path.join(path.basename(cur), suffix);
            cur = parent;
        }
    }
}

// Resolves a user path against the project root and guarantees the result
// stays inside it — lexically AND through symlinks. Absolute paths inside
// the project are accepted; anything above the project root is refused.
//
// `allowRoot: false` is for destructive operations: containment alone permits
// the root itself (needed by list_directory/stat on "."), which would let a
// `delete_directory { path: "." }` wipe the entire project.
async function resolveWithin(ctx, userPath = ".", { allowRoot = true } = {}) {
    const root = await projectRoot(ctx);
    const raw = String(userPath);

    const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
    assertWithin(root, abs);

    const real = await realpathUpTo(abs);
    assertWithin(root, real);

    if (!allowRoot && real === root) {
        throw new Error("Access denied: refusing to operate on the project root directory itself.");
    }

    return real;
}

async function walkDir(dir) {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    const results = [];
    for (const entry of entries) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            results.push(...await walkDir(fullPath));
        } else {
            results.push(fullPath);
        }
    }
    return results;
}

// Translates a glob pattern ("src/**/*.js", "*.md", "report?.txt") into a
// RegExp. Supports * (no /), ** (any depth), ? (single non-/ char).
function globToRegExp(pattern) {
    let re = "";
    for (let i = 0; i < pattern.length; i++) {
        const c = pattern[i];
        if (c === "*") {
            if (pattern[i + 1] === "*") {
                if (pattern[i + 2] === "/") { re += "(?:.*/)?"; i += 2; }
                else { re += ".*"; i++; }
            } else {
                re += "[^/]*";
            }
        } else if (c === "?") {
            re += "[^/]";
        } else {
            re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
        }
    }
    return new RegExp(`^${re}$`);
}

// ── tool handlers ────────────────────────────────────────────────────────────
// Every handler receives (args, ctx) — ctx.projectPath is the project's set
// path and the hard boundary for all filesystem access.

async function readFile(args, ctx) {
    const resolved = await resolveWithin(ctx, args.path);

    const start = Math.max(1, Math.floor(Number(args.offset)) || 1);
    const max = Math.min(Math.max(1, Math.floor(Number(args.limit)) || MAX_READ_LINES), MAX_READ_LINES);

    const text = await fsp.readFile(resolved, "utf-8");
    const allLines = text.split("\n");
    const slice = allLines.slice(start - 1, start - 1 + max);
    const end = start - 1 + slice.length;

    let content = slice.length
        ? slice.map((line, i) => `${String(start + i).padStart(4)}: ${line}`).join("\n")
        : "(empty file or offset past end)";

    if (end < allLines.length) {
        content += `\n\n[Showing lines ${start}-${end} of ${allLines.length}. Use offset ${end + 1} to continue reading.]`;
    }

    return content;
}

async function writeFile(args, ctx) {
    const resolved = await resolveWithin(ctx, args.path);
    // Missing parent directories are created so new nested files work.
    await fsp.mkdir(path.dirname(resolved), { recursive: true });
    await fsp.writeFile(resolved, args.content, "utf-8");
    return "File written";
}

async function appendFile(args, ctx) {
    const resolved = await resolveWithin(ctx, args.path);
    await fsp.mkdir(path.dirname(resolved), { recursive: true });
    await fsp.appendFile(resolved, args.content, "utf-8");
    return "Content appended";
}

// Exact-text replace, OpenCode-style: oldString must match exactly once
// unless replaceAll is set — ambiguous edits are refused so the model is
// forced to add context rather than corrupt the file.
async function editFile(args, ctx) {
    if (!args.oldString) throw new Error("oldString is required");
    if (args.oldString === args.newString) throw new Error("oldString and newString are identical");

    const resolved = await resolveWithin(ctx, args.path);
    const text = await fsp.readFile(resolved, "utf-8");

    const occurrences = text.split(args.oldString).length - 1;
    if (occurrences === 0) {
        throw new Error("oldString not found in file. Read the file first and copy the exact text, including whitespace.");
    }
    if (occurrences > 1 && !args.replaceAll) {
        throw new Error(`oldString found ${occurrences} times. Include more surrounding context to make it unique, or pass replaceAll: true to replace every occurrence.`);
    }

    const updated = args.replaceAll
        ? text.split(args.oldString).join(args.newString)
        : text.replace(args.oldString, args.newString);

    await fsp.writeFile(resolved, updated, "utf-8");
    return `Replaced ${args.replaceAll ? occurrences : 1} occurrence(s)`;
}

async function deleteFile(args, ctx) {
    await fsp.unlink(await resolveWithin(ctx, args.path, { allowRoot: false }));
    return "File deleted";
}

async function moveFile(args, ctx) {
    await fsp.rename(await resolveWithin(ctx, args.source), await resolveWithin(ctx, args.destination));
    return "File moved";
}

async function copyFile(args, ctx) {
    await fsp.copyFile(await resolveWithin(ctx, args.source), await resolveWithin(ctx, args.destination));
    return "File copied";
}

async function listDirectory(args, ctx) {
    const entries = await fsp.readdir(await resolveWithin(ctx, args.path), { withFileTypes: true });
    return entries
        .map(e => ({ name: e.name, type: e.isDirectory() ? "directory" : "file" }))
        .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1));
}

async function createDirectory(args, ctx) {
    await fsp.mkdir(await resolveWithin(ctx, args.path), { recursive: true });
    return "Directory created";
}

async function deleteDirectory(args, ctx) {
    await fsp.rm(await resolveWithin(ctx, args.path, { allowRoot: false }), { recursive: true, force: true });
    return "Directory deleted";
}

async function stat(args, ctx) {
    const s = await fsp.stat(await resolveWithin(ctx, args.path));
    return {
        size: s.size,
        isFile: s.isFile(),
        isDirectory: s.isDirectory(),
        created: s.birthtime,
        modified: s.mtime,
        accessed: s.atime,
        mode: s.mode.toString(8)
    };
}

async function searchFiles(args, ctx) {
    if (!args.pattern) throw new Error("pattern is required");
    const base = await resolveWithin(ctx, args.directory);
    const all = await walkDir(base);
    const matches = all
        .filter(f => path.basename(f).includes(args.pattern))
        .map(f => path.relative(base, f));
    return matches.length ? matches : "No files match";
}

async function glob(args, ctx) {
    if (!args.pattern) throw new Error("pattern is required (e.g. 'src/**/*.js')");
    const base = await resolveWithin(ctx, args.directory);
    const regex = globToRegExp(args.pattern);
    const all = await walkDir(base);
    const matches = all
        .map(f => path.relative(base, f))
        .filter(rel => regex.test(rel))
        .sort();
    return matches.length ? matches : "No files match";
}

// Hardened content search: safe regex, junk dirs skipped, binary and oversized
// files skipped, matches capped so the result can never flood the context.
async function grep(args, ctx) {
    if (!args.pattern) throw new Error("pattern is required");

    let regex;
    try {
        regex = new RegExp(args.pattern);
    } catch (e) {
        throw new Error(`Invalid regex: ${e.message}`);
    }

    const base = await resolveWithin(ctx, args.directory);
    const includeRe = args.include ? globToRegExp(args.include) : null;
    const cap = Math.min(Math.max(1, Math.floor(Number(args.maxResults)) || 100), MAX_GREP_MATCHES);

    const results = [];
    let truncated = false;

    for (const file of await walkDir(base)) {
        if (results.length >= cap) { truncated = true; break; }

        if (includeRe && !includeRe.test(path.basename(file))) continue;

        try {
            const s = await fsp.stat(file);
            if (s.size > MAX_GREP_FILE_BYTES) continue;

            const buf = await fsp.readFile(file);
            if (buf.slice(0, 8192).includes(0)) continue; // binary

            const hits = [];
            const lines = buf.toString("utf-8").split("\n");
            for (let i = 0; i < lines.length; i++) {
                if (regex.test(lines[i])) {
                    hits.push({ line: i + 1, text: lines[i] });
                    if (hits.length >= 20) break; // per-file cap
                }
            }
            if (hits.length > 0) results.push({ file: path.relative(base, file), hits });
        } catch {
            // skip unreadable files
        }
    }

    if (results.length === 0) return "No matches";
    return {
        matches: results,
        truncated: truncated || undefined
    };
}

// ── tool definitions ─────────────────────────────────────────────────────────
// Descriptions are task-oriented (when to reach for the tool) because they are
// embedded and semantically ranked per turn — same contract as MCP tools.

const fsTools = [
    {
        name: "read_file",
        description: "Read the contents of a file in the project, optionally restricted to a line range. Returns lines prefixed with their line number, capped at 2000 lines per call with a notice telling you where to continue. Use offset/limit to page through large files instead of re-reading them whole.",
        inputSchema: {
            type: "object",
            properties: {
                path: { type: "string", description: "Path relative to the project directory (absolute paths inside the project also work)" },
                offset: { type: "number", description: "1-based line to start reading from (default 1)" },
                limit: { type: "number", description: "Maximum number of lines to read (default 2000)" }
            },
            required: ["path"]
        },
        execute: readFile
    },
    {
        name: "edit_file",
        description: "Replace an exact text snippet inside a project file (partial edit). oldString must match the file content exactly once, so include enough surrounding context to make it unique; pass replaceAll to replace every occurrence. Read the file first and copy the exact text including whitespace. Use for targeted changes instead of rewriting whole files.",
        inputSchema: {
            type: "object",
            properties: {
                path: { type: "string", description: "Path relative to the project directory" },
                oldString: { type: "string", description: "Exact existing text to replace" },
                newString: { type: "string", description: "Replacement text" },
                replaceAll: { type: "boolean", description: "Replace every occurrence instead of exactly one (default false)" }
            },
            required: ["path", "oldString", "newString"]
        },
        execute: editFile
    },
    {
        name: "write_file",
        description: "Write content to a file in the project, overwriting it if it exists. Creates the file if needed. For modifying part of an existing file prefer edit_file.",
        inputSchema: {
            type: "object",
            properties: {
                path: { type: "string" },
                content: { type: "string" }
            },
            required: ["path", "content"]
        },
        execute: writeFile
    },
    {
        name: "append_file",
        description: "Append content to the end of a project file without touching existing content.",
        inputSchema: {
            type: "object",
            properties: {
                path: { type: "string" },
                content: { type: "string" }
            },
            required: ["path", "content"]
        },
        execute: appendFile
    },
    {
        name: "delete_file",
        description: "Delete a file at the given path inside the project.",
        inputSchema: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"]
        },
        execute: deleteFile
    },
    {
        name: "move_file",
        description: "Move or rename a file from source to destination within the project.",
        inputSchema: {
            type: "object",
            properties: {
                source: { type: "string" },
                destination: { type: "string" }
            },
            required: ["source", "destination"]
        },
        execute: moveFile
    },
    {
        name: "copy_file",
        description: "Copy a file from source to destination within the project.",
        inputSchema: {
            type: "object",
            properties: {
                source: { type: "string" },
                destination: { type: "string" }
            },
            required: ["source", "destination"]
        },
        execute: copyFile
    },
    {
        name: "list_directory",
        description: "List the files and folders directly inside a project directory, directories first, each labeled by type. For recursive name-pattern search use search_files, for pattern matching use glob.",
        inputSchema: {
            type: "object",
            properties: { path: { type: "string", description: "Directory relative to the project directory (default: project root)" } },
            required: ["path"]
        },
        execute: listDirectory
    },
    {
        name: "create_directory",
        description: "Create a directory inside the project, including any missing nested directories.",
        inputSchema: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"]
        },
        execute: createDirectory
    },
    {
        name: "delete_directory",
        description: "Recursively delete a project directory and everything inside it.",
        inputSchema: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"]
        },
        execute: deleteDirectory
    },
    {
        name: "stat",
        description: "Get metadata of a project file or directory: size, type, permissions and timestamps.",
        inputSchema: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"]
        },
        execute: stat
    },
    {
        name: "search_files",
        description: "Recursively find files in the project whose NAME contains a substring. For matching a glob pattern like src/**/*.js use glob, for searching file CONTENTS use grep.",
        inputSchema: {
            type: "object",
            properties: {
                directory: { type: "string", description: "Directory to search in, relative to the project directory (default: project root)" },
                pattern: { type: "string", description: "Substring to match against file names" }
            },
            required: ["pattern"]
        },
        execute: searchFiles
    },
    {
        name: "glob",
        description: "Recursively find project files by glob pattern, e.g. 'src/**/*.js', '*.md', 'report?.txt'. Supports * (within a path segment), ** (any depth) and ? (single character). For substring name search use search_files, for content search use grep.",
        inputSchema: {
            type: "object",
            properties: {
                directory: { type: "string", description: "Directory to search in, relative to the project directory (default: project root)" },
                pattern: { type: "string", description: "Glob pattern matched against paths relative to the directory" }
            },
            required: ["pattern"]
        },
        execute: glob
    },
    {
        name: "grep",
        description: "Search file CONTENTS for a regex pattern across the project directory recursively. Returns matching file paths with line numbers and text, capped so large result sets never flood the context. Skips binaries, huge files and node_modules. Narrow with include (glob on file name, e.g. '*.js') and maxResults.",
        inputSchema: {
            type: "object",
            properties: {
                directory: { type: "string", description: "Directory to search in, relative to the project directory (default: project root)" },
                pattern: { type: "string", description: "Regular expression to match against lines" },
                include: { type: "string", description: "Optional glob filter on file names, e.g. '*.js'" },
                maxResults: { type: "number", description: "Maximum number of files with matches to return (default 100, max 200)" }
            },
            required: ["pattern"]
        },
        execute: grep
    }
];

export default fsTools;
