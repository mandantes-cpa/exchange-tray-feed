import type { StatusSnapshot } from "./rates";

/**
 * The status page.
 *
 * It keeps its own file so a test can render it without the Worker runtime.
 */
/** `2026-12-13 13:42:07 UTC` from Unix seconds. */
function fmtUtc(seconds: number): string {
  return `${new Date(seconds * 1000).toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

/** `3 s ago`, `2 min ago`, `4 h ago`. */
function ago(seconds: number): string {
  const span = Math.max(0, Math.floor(seconds));
  if (span < 90) return `${span} s ago`;
  if (span < 5400) return `${Math.round(span / 60)} min ago`;
  if (span < 172800) return `${Math.round(span / 3600)} h ago`;
  return `${Math.round(span / 86400)} days ago`;
}

function esc(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * The status page.
 *
 * Every line comes from what the cron wrote down, so a "Last check" column that
 * keeps moving is proof that the cron runs.
 */
export function statusPage(status: StatusSnapshot): string {
  const rows = status.pairs.length
    ? status.pairs
        .map((row) => {
          const quiet = status.now - row.checked;
          const state =
            row.checked === 0
              ? '<span class="warn">never checked</span>'
              : quiet > 180
                ? `<span class="warn">no check for ${ago(quiet)}</span>`
                : `ok · ${ago(quiet)}`;
          const problem = row.error ? `<div class="error">${esc(row.error)}</div>` : "";
          return `<tr>
        <td class="pair">${esc(row.pair)}</td>
        <td class="number">${row.rate === null ? "—" : row.rate}</td>
        <td>${row.stamp ? fmtUtc(row.stamp) : "—"}</td>
        <td>${row.checked ? fmtUtc(row.checked) : "—"}</td>
        <td class="state">${state}${problem}</td>
      </tr>`;
        })
        .join("\n")
    : '<tr><td colspan="5" class="empty">No pair is watched yet. Start Exchange Tray and set the rate feed address; the first connection adds the pair here.</td></tr>';

  const newest = status.pairs.reduce((best, row) => Math.max(best, row.checked), 0);
  const quiet = status.now - newest;
  const note =
    status.pairs.length === 0
      ? '<p class="note">No pair is watched, so the cron has nothing to check and stops at once.</p>'
      : newest === 0
        ? '<p class="note warn">No check has been written down yet. The next cron run, within a minute, adds one.</p>'
        : quiet > 180
          ? `<p class="note warn">The last check was ${ago(quiet)}. The cron may be stopped.</p>`
          : '<p class="note ok">The cron is checking every minute.</p>';

  const pairs = status.pairs.length === 1 ? "" : "s";
  const apps = status.connections === 1 ? "" : "s";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="30">
<title>Exchange Tray rate feed — status</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; margin: 2.5rem auto; max-width: 52rem; padding: 0 1rem; color: #1b1b1b; }
  h1 { font-size: 1.3rem; margin: 0 0 .3rem; }
  p.lead { margin: 0 0 1.2rem; color: #555; }
  p.note { margin: 0 0 1.2rem; padding: .6rem .8rem; border-radius: .4rem; background: #f4f4f4; }
  p.ok { border-left: 3px solid #2e7d32; }
  p.warn, .warn { color: #b3261e; }
  p.warn { border-left: 3px solid #b3261e; background: #fdf3f2; }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; padding: .5rem .6rem; border-bottom: 1px solid #e6e6e6; vertical-align: top; }
  th { font-weight: 600; color: #444; font-size: .9rem; }
  td.pair { font-weight: 600; white-space: nowrap; }
  td.number { font-variant-numeric: tabular-nums; }
  td.empty { color: #555; padding: 1rem .6rem; }
  td.state { white-space: nowrap; }
  div.error { color: #b3261e; font-size: .85rem; margin-top: .2rem; white-space: normal; }
  footer { margin-top: 1.6rem; color: #666; font-size: .85rem; }
</style>
</head>
<body>
<h1>Exchange Tray rate feed</h1>
<p class="lead">Checked ${fmtUtc(status.now)} · ${status.pairs.length} watched pair${pairs} · ${status.connections} app${apps} connected. This page reloads itself every 30 seconds.</p>
${note}
<table>
  <thead><tr><th>Pair</th><th>Rate</th><th>Quote from Wise</th><th>Last check</th><th>State</th></tr></thead>
  <tbody>
      ${rows}
  </tbody>
</table>
<footer>A rate that did not move is not written and not sent. The pair list is what a connected app asked for; a pair nobody has watched for a week is dropped.</footer>
</body>
</html>
`;
}
