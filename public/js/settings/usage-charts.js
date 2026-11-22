/** Dependency-free SVG charts for the Usage dashboard. No external library. */

const W = 600;
const PAD_L = 48;
const PAD_R = 10;
const PAD_T = 12;
const PAD_B = 26;

export function formatNumber(value) {
    const n = Number(value) || 0;
    if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
    if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
    if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
    return String(Math.round(n));
}

export function formatBytes(value) {
    const n = Number(value) || 0;
    if (!n) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1);
    return `${(n / Math.pow(1024, i)).toFixed(i ? 1 : 0)} ${units[i]}`;
}

export function formatDuration(seconds) {
    const s = Math.max(0, Math.floor(Number(seconds) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h) return `${h}h ${m}m`;
    if (m) return `${m}m ${s % 60}s`;
    return `${s}s`;
}

export function formatClock(seconds) {
    const s = Math.max(0, Math.floor(Number(seconds) || 0));
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    return [d ? `${d}d` : null, h ? `${h}h` : null, `${m}m`].filter(Boolean).join(" ");
}

function esc(value) {
    return String(value).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function niceMax(value) {
    if (value <= 0) return 1;
    const exp = Math.floor(Math.log10(value));
    const base = Math.pow(10, exp);
    return Math.ceil(value / base) * base;
}

function emptyChart(label = "No data in this range") {
    return `<div class="usage-chart-empty">${esc(label)}</div>`;
}

function xLabels(rows) {
    if (rows.length <= 3) return rows.map((r, i) => ({ i, label: r.bucket }));
    return [0, Math.floor((rows.length - 1) / 2), rows.length - 1]
        .map(i => ({ i, label: rows[i].bucket }));
}

/** Stacked bars. `keys` = [{ key, label, color }]. */
export function stackedBars(series, keys, { height = 130, format = formatNumber, emptyLabel } = {}) {
    const rows = (series || []).filter(r => keys.some(k => Number(r[k.key]) > 0));
    if (!rows.length) return emptyChart(emptyLabel);

    const plotW = W - PAD_L - PAD_R;
    const plotH = height - PAD_T - PAD_B;
    const max = niceMax(Math.max(...rows.map(r => keys.reduce((s, k) => s + (Number(r[k.key]) || 0), 0))));
    const slot = plotW / rows.length;
    const barW = Math.max(2, Math.min(46, slot * 0.62));

    let bars = "";
    rows.forEach((row, i) => {
        let y = PAD_T + plotH;
        const cx = PAD_L + slot * i + slot / 2;
        for (const k of keys) {
            const value = Number(row[k.key]) || 0;
            if (!value) continue;
            const h = (value / max) * plotH;
            y -= h;
            bars += `<rect class="usage-bar" x="${(cx - barW / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(0.5, h).toFixed(1)}" fill="${k.color}" rx="1.5">` +
                `<title>${esc(row.bucket)} — ${esc(k.label)}: ${esc(format(value))}</title></rect>`;
        }
    });

    const grid = [0, 0.5, 1].map(p => {
        const y = PAD_T + plotH * (1 - p);
        return `<line class="usage-grid-line" x1="${PAD_L}" y1="${y.toFixed(1)}" x2="${W - PAD_R}" y2="${y.toFixed(1)}"/>` +
            `<text class="usage-axis" x="${PAD_L - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end">${esc(format(max * p))}</text>`;
    }).join("");

    const labels = xLabels(rows).map(({ i, label }) =>
        `<text class="usage-axis" x="${(PAD_L + slot * i + slot / 2).toFixed(1)}" y="${height - 6}" text-anchor="middle">${esc(label)}</text>`
    ).join("");

    return `<svg class="usage-svg" viewBox="0 0 ${W} ${height}" role="img" aria-label="${esc(keys.map(k => k.label).join(", "))} over time">${grid}${bars}${labels}</svg>`;
}

/** Single-series line with a soft filled area. */
export function lineChart(series, key, { height = 130, color = "var(--accent)", format = formatNumber, emptyLabel } = {}) {
    const rows = (series || []).filter(r => Number(r[key]) > 0 || r[key] === 0);
    if (!rows.length) return emptyChart(emptyLabel);

    const plotW = W - PAD_L - PAD_R;
    const plotH = height - PAD_T - PAD_B;
    const max = niceMax(Math.max(1, ...rows.map(r => Number(r[key]) || 0)));
    const slot = rows.length === 1 ? plotW : plotW / (rows.length - 1);
    const points = rows.map((r, i) => ({
        x: PAD_L + slot * i,
        y: PAD_T + plotH - ((Number(r[key]) || 0) / max) * plotH,
        row: r
    }));
    const path = points.map((p, i) => `${i ? "L" : "M"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
    const area = `${path} L${points.at(-1).x.toFixed(1)},${(PAD_T + plotH).toFixed(1)} L${points[0].x.toFixed(1)},${(PAD_T + plotH).toFixed(1)} Z`;

    const grid = [0, 0.5, 1].map(p => {
        const y = PAD_T + plotH * (1 - p);
        return `<line class="usage-grid-line" x1="${PAD_L}" y1="${y.toFixed(1)}" x2="${W - PAD_R}" y2="${y.toFixed(1)}"/>` +
            `<text class="usage-axis" x="${PAD_L - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end">${esc(format(max * p))}</text>`;
    }).join("");

    const dots = points.map(p =>
        `<circle class="usage-dot" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="2.5" fill="${color}"><title>${esc(p.row.bucket)}: ${esc(format(p.row[key]))}</title></circle>`
    ).join("");

    const labels = xLabels(rows).map(({ i, label }) =>
        `<text class="usage-axis" x="${points[i].x.toFixed(1)}" y="${height - 6}" text-anchor="middle">${esc(label)}</text>`
    ).join("");

    return `<svg class="usage-svg" viewBox="0 0 ${W} ${height}" role="img" aria-label="${esc(key)} over time">` +
        `<path d="${area}" fill="${color}" opacity="0.12"/>${grid}` +
        `<path d="${path}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round"/>${dots}${labels}</svg>`;
}
