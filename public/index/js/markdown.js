/** Marked + highlight.js setup and streaming renderer for assistant messages. **/

import { escapeHtml, domPurifyConfig } from "./state.js";

export function setupMarked() {
    marked.setOptions({ breaks: true, gfm: true });
    marked.use({
        renderer: {
            code({ text, lang }) {
                const validLang = (lang && hljs.getLanguage(lang)) ? lang : 'plaintext';
                const highlighted = validLang !== 'plaintext' ? hljs.highlight(text, { language: validLang }).value : escapeHtml(text);
                return `
                <div class="code-wrapper">
                    <div class="code-header">
                        <span class="code-lang">${validLang === 'plaintext' ? 'code' : validLang}</span>
                        <button class="copy-btn" title="Copy code">
                            <i class="fa-regular fa-copy"></i> <span class="copy-text">Copy</span>
                        </button>
                    </div>
                    <pre><code class="hljs language-${validLang}">${highlighted}</code></pre>
                </div>`;
            }
        }
    });
}

/**
 * Streaming markdown renderer (plan §7).
 *
 * - Buffers deltas and renders at most once per requestAnimationFrame.
 * - marked.lexer(fullText) splits the text into block tokens; every block
 *   except the last is "frozen": rendered once, sanitized once, and kept as
 *   its own DOM node. Only the last (still-growing) block is re-rendered
 *   per frame — never a full marked.parse per delta.
 * - On stream end a single full marked.parse + DOMPurify.sanitize pass fixes
 *   cross-block constructs (reference links, setext headings).
 * - The identical DOMPurify config is used for the per-block and final passes.
 */
export function createStreamingRenderer(bubble) {
    let fullText = "";
    let raf = 0;
    let frozenRawLen = 0;   // how much of fullText is already frozen

    const doneEl = document.createElement("div");
    doneEl.className = "md-frozen";
    const liveEl = document.createElement("div");
    liveEl.className = "md-live";
    bubble.replaceChildren(doneEl, liveEl);

    const sanitize = (html) => DOMPurify.sanitize(html, domPurifyConfig);

    function render() {
        raf = 0;
        let tokens;
        try {
            tokens = marked.lexer(fullText);
        } catch {
            return;
        }

        // Freeze all completed blocks (everything before the last token).
        // Freezing is monotonic: if a later re-lex merges frozen blocks back
        // together (setext heading), the frozen region is left untouched —
        // the final pass renders it correctly.
        if (tokens.length > 1) {
            const prefix = tokens.slice(0, -1).map(t => t.raw).join("");
            if (prefix.length > frozenRawLen && fullText.startsWith(prefix)) {
                const newly = prefix.slice(frozenRawLen);
                const tpl = document.createElement("template");
                tpl.innerHTML = sanitize(marked.parse(newly));
                doneEl.appendChild(tpl.content);
                frozenRawLen = prefix.length;
            }
        }

        liveEl.innerHTML = sanitize(marked.parse(fullText.slice(frozenRawLen)));
    }

    return {
        /** Appends a delta and schedules a rAF render (at most one per frame). */
        push(delta) {
            fullText += delta;
            if (!raf) raf = requestAnimationFrame(render);
        },
        /** Discard a streamed draft (e.g. a preamble that became a tool call). */
        clear() {
            if (raf) { cancelAnimationFrame(raf); raf = 0; }
            fullText = "";
            frozenRawLen = 0;
            doneEl.replaceChildren();
            liveEl.replaceChildren();
        },
        /** Final pass: one full parse + sanitize of the complete text. */
        finish() {
            if (raf) { cancelAnimationFrame(raf); raf = 0; }
            bubble.innerHTML = sanitize(marked.parse(fullText));
        }
    };
}
