import type { StatusSnapshot } from "./rates";

/** The one sentence at the top of a page that has pairs. */
function bandHtml(v: Verdict): string {
  return `<section class="verdict ${v.mood}">
  <span class="dot" aria-hidden="true"></span>
  <div class="verdict-text">
    <p class="verdict-line">${v.line}</p>
    <p class="verdict-detail">${v.detail}</p>
  </div>
</section>`;
}

/**
 * The status page.
 *
 * It keeps its own file so a test can render it without the Worker runtime. The
 * page is the feed's only human surface: it answers one question, "is the cron
 * still checking", then lists the pairs it checks.
 */

/** `13:42:07` from Unix seconds. The page says once that times are UTC. */
function clock(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(11, 19);
}

/** The machine-readable form of `clock()`. */
function iso(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(0, 19) + "Z";
}

/** `3 s ago`, `2 min ago`, `4 h ago`. */
function ago(seconds: number): string {
  const span = Math.max(0, Math.floor(seconds));
  if (span < 90) return `${span} s ago`;
  if (span < 5400) return `${Math.round(span / 60)} min ago`;
  if (span < 172800) return `${Math.round(span / 3600)} h ago`;
  return `${Math.round(span / 86400)} days ago`;
}

/** `64.0825`, and `1,234.56` for a rate in the thousands. */
function rate(value: number): string {
  return value.toLocaleString("en-US", { maximumFractionDigits: 6 });
}

function esc(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** How late a check is when the page stops calling the cron healthy. */
const LATE = 180;

type Mood = "ok" | "late" | "waiting";

type Verdict = { mood: Mood; line: string; detail: string };

/**
 * The one sentence at the top: what the cron is doing, and the numbers behind it.
 *
 * The mood picks the tint, so a stopped cron is visible before any word is read.
 */
function appLabel(connections: number, devices: number): string {
  const apps = `${connections} app${connections === 1 ? "" : "s"} connected`;
  const registered = `${devices} device${devices === 1 ? "" : "s"} registered`;
  if (devices === 0) return apps;
  if (connections === 0) return registered;
  return `${apps} · ${registered}`;
}

function verdict(status: StatusSnapshot): Verdict {
  const { pairs, now } = status;
  const devices = status.devices ?? 0;
  const watchers = status.connections + devices;
  const apps = appLabel(status.connections, devices);
  const newest = pairs.reduce((best, row) => Math.max(best, row.checked), 0);
  // Nothing is checked while no app is connected or registered, so an old check
  // is not a fault: the page must not call the cron stopped for doing what it should.
  if (watchers === 0) {
    return {
      mood: "waiting",
      line: "No app is connected",
      detail:
        newest === 0
          ? "The cron asks Wise nothing until an app connects"
          : `The cron asks Wise nothing until an app connects · last check ${ago(now - newest)}`,
    };
  }
  if (newest === 0) {
    return {
      mood: "waiting",
      line: "Waiting for the first check",
      detail: `The next cron run adds one, within a minute · ${apps}`,
    };
  }
  const quiet = now - newest;
  if (quiet > LATE) {
    return {
      mood: "late",
      line: "The cron may be stopped",
      detail: `Its last check was ${ago(quiet)} · ${apps}`,
    };
  }
  // The cron is fine, but a pair it has not reached is the thing to say next: the
  // page is read to find out what needs attention, not only what is healthy.
  const late = pairs.filter((row) => row.checked > 0 && now - row.checked > LATE);
  if (late.length > 0) {
    const oldest = late.reduce((best, row) => Math.min(best, row.checked), Number.MAX_SAFE_INTEGER);
    return {
      mood: "late",
      line: `${late.length} pair${late.length === 1 ? "" : "s"} behind`,
      detail: `Their last check was ${ago(now - oldest)} · the newest was ${ago(quiet)}`,
    };
  }
  return {
    mood: "ok",
    line: "The cron is checking every minute",
    detail: `Last check ${ago(quiet)} · ${apps}`,
  };
}

/**
 * One watched pair.
 *
 * The absolute time and how long ago it was sit on one line, because that pair
 * is what tells a healthy row from a late one. A failed check gets its own row
 * under the pair, so a long message cannot squeeze the columns.
 */
function rowHtml(row: StatusSnapshot["pairs"][number], now: number, watching: boolean): string {
  // Without a socket the pair is not checked on purpose, so it is not behind.
  const late = watching && row.checked > 0 && now - row.checked > LATE;

  const rateCell =
    row.rate === null
      ? `<span class="none">none yet</span>`
      : `<span class="rate">${rate(row.rate)}</span>`;

  const quote = row.stamp
    ? `<time datetime="${iso(row.stamp)}">${clock(row.stamp)}</time>`
    : `<span class="none">—</span>`;

  const check =
    row.checked === 0
      ? `<span class="none">not yet</span>`
      : `<span class="pair-check${late ? " late" : ""}"><time datetime="${iso(
          row.checked,
        )}">${clock(row.checked)}</time><span class="ago">${ago(now - row.checked)}</span></span>`;

  const problem = row.error
    ? `<tr class="problem"><td colspan="4"><span class="problem-mark" aria-hidden="true">!</span>${esc(row.error)}</td></tr>`
    : "";

  return `<tr>
        <td class="pair">${esc(row.pair)}</td>
        <td class="num" data-label="Rate">${rateCell}</td>
        <td class="time" data-label="Wise quote">${quote}</td>
        <td class="time" data-label="Last check">${check}</td>
      </tr>${problem}`;
}

/**
 * The status page.
 *
 * Every line comes from what the cron wrote down, so a "Last check" column that
 * keeps moving is proof that the cron runs.
 */
export function statusPage(status: StatusSnapshot): string {
  const now = status.now;
  const empty = status.pairs.length === 0;
  const band = empty ? "" : bandHtml(verdict(status));

  const watchers = status.connections + (status.devices ?? 0);
  const body = empty
    ? `<div class="empty">
        <p class="empty-line">Nothing to check yet</p>
        <p class="empty-detail">No pair is watched. Start Exchange Tray and set this feed's address; its first connection adds the pair here.</p>
        <p class="empty-note">Nothing is stored until then, and the cron stops at once.</p>
      </div>`
    : `<table>
        <caption class="visually-hidden">The watched pairs, their latest rate and the time of the last check. Times are UTC.</caption>
        <thead>
          <tr>
            <th scope="col">Pair</th>
            <th scope="col" class="num">Rate</th>
            <th scope="col">Wise quote</th>
            <th scope="col">Last check</th>
          </tr>
        </thead>
        <tbody>
          ${status.pairs.map((row) => rowHtml(row, now, watchers > 0)).join("\n")}
        </tbody>
      </table>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="30">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Crect width='16' height='16' rx='4' fill='%231b1b1b'/%3E%3Cpath d='M3.5 10.5 6.5 7l2.5 2 3.5-4' stroke='%23fff' stroke-width='1.6' fill='none' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E">
<title>Exchange Tray rate feed — status</title>
<style>
  :root {
    color-scheme: light;
    --ink: #1b1b1b;
    --muted: #5c5c5c;
    --line: #e5e5e5;
    --page: #f6f6f6;
    --card: #ffffff;
    --raise: #fafafa;
    --ok-ink: #1f5d26;
    --ok-fill: #edf6ee;
    --late-ink: #971a12;
    --late-fill: #fdefee;
    --idle-ink: #4a4a4a;
    --idle-fill: #f3f3f3;
    --select: #d9e8da;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      color-scheme: dark;
      --ink: #eaeaea;
      --muted: #a3a3a3;
      --line: #2c2c2c;
      --page: #111111;
      --card: #1b1b1b;
      --raise: #242424;
      --ok-ink: #93d79d;
      --ok-fill: #16251a;
      --late-ink: #f0a49b;
      --late-fill: #2a1513;
      --idle-ink: #bdbdbd;
      --idle-fill: #212121;
      --select: #2f4632;
    }
  }
  * { box-sizing: border-box; }
  html { -webkit-text-size-adjust: 100%; }
  body {
    margin: 0 auto;
    max-width: 58rem;
    padding: clamp(1.5rem, 4vw, 3rem) clamp(1rem, 4vw, 2.5rem) 4rem;
    color: var(--ink);
    background: var(--page);
    font: 400 16px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif;
    font-variant-numeric: tabular-nums;
    -webkit-font-smoothing: antialiased;
  }
  ::selection { background: var(--select); }
  :focus-visible { outline: 2px solid var(--ok-ink); outline-offset: 2px; border-radius: 4px; }

  .head { display: flex; flex-wrap: wrap; gap: .25rem 1rem; align-items: baseline; justify-content: space-between; margin-bottom: 1.5rem; }
  h1 { margin: 0; font-size: 1.3rem; font-weight: 600; letter-spacing: -.01em; text-wrap: balance; }
  .asof { margin: 0; font-size: .8125rem; color: var(--muted); }
  .asof time { color: var(--ink); }

  .verdict { display: flex; gap: .75rem; padding: 1rem 1.125rem; border: 1px solid transparent; border-radius: 14px; background: var(--idle-fill); }
  .verdict.ok { background: var(--ok-fill); border-color: color-mix(in srgb, var(--ok-ink) 22%, transparent); }
  .verdict.late { background: var(--late-fill); border-color: color-mix(in srgb, var(--late-ink) 30%, transparent); }
  .verdict.waiting { background: var(--idle-fill); border-color: var(--line); }
  .dot { flex: none; width: .5rem; height: .5rem; margin-top: .45rem; border-radius: 50%; background: var(--muted); }
  .verdict.ok .dot { background: var(--ok-ink); }
  .verdict.late .dot { background: var(--late-ink); animation: breathe 2.4s ease-in-out infinite; }
  .verdict-text { min-width: 0; }
  .verdict-line { margin: 0; font-size: .9375rem; font-weight: 600; }
  .verdict.ok .verdict-line { color: var(--ok-ink); }
  .verdict.late .verdict-line { color: var(--late-ink); }
  .verdict-detail { margin: .15rem 0 0; font-size: .8125rem; color: var(--muted); }
  @keyframes breathe { 50% { opacity: .35; } }

  .card { margin-top: 1.25rem; border: 1px solid var(--line); border-radius: 14px; background: var(--card); overflow: hidden; }
  table { width: 100%; border-collapse: collapse; }
  @media (min-width: 40.0625rem) {
    table { table-layout: fixed; }
    thead th:nth-child(1), tbody td:nth-child(1) { width: 22%; }
    thead th:nth-child(2), tbody td:nth-child(2) { width: 17%; }
    thead th:nth-child(3), tbody td:nth-child(3) { width: 30%; }
    thead th:nth-child(4), tbody td:nth-child(4) { width: 31%; }
  }
  thead th {
    padding: .625rem 1.125rem;
    background: var(--raise);
    border-bottom: 1px solid var(--line);
    text-align: left;
    font-size: .6875rem;
    font-weight: 600;
    letter-spacing: .07em;
    text-transform: uppercase;
    color: var(--muted);
  }
  tbody td { padding: 1rem 1.125rem; border-top: 1px solid var(--line); vertical-align: baseline; }
  tbody tr:first-child td { border-top: 0; }
  .num { text-align: right; }
  th.num { text-align: right; }
  .rate { font-size: 1.0625rem; font-weight: 600; letter-spacing: -.01em; }
  .pair { font-weight: 600; white-space: nowrap; }
  .time { color: var(--muted); font-size: .875rem; white-space: nowrap; }
  .time time { color: var(--ink); font-variant-numeric: tabular-nums; }
  .pair-check { display: inline-flex; gap: .5rem; align-items: baseline; }
  .pair-check.late time { color: var(--late-ink); font-weight: 600; }
  .pair-check.late .ago { color: var(--late-ink); }
  .ago { color: var(--muted); }
  .ago::before { content: "·"; margin-right: .3rem; opacity: .55; }
  .none { color: var(--muted); font-style: italic; }
  .problem td { padding-top: 0; border-top: 0; color: var(--late-ink); font-size: .8125rem; }
  .problem-mark { display: inline-block; margin-right: .375rem; font-weight: 700; }

  .empty { padding: 2rem 1.25rem; }
  .empty-line { margin: 0 0 .35rem; font-size: 1.0625rem; font-weight: 600; }
  .empty-detail { margin: 0; color: var(--muted); font-size: .9375rem; max-width: 48ch; }
  .empty-note { margin: .75rem 0 0; color: var(--muted); font-size: .8125rem; }

  .notes { margin: 1.25rem 0 0; padding: 0; list-style: none; color: var(--muted); font-size: .8125rem; }
  .notes li { margin-top: .25rem; }
  .notes li:first-child { margin-top: 0; }

  .visually-hidden { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }

  @media (prefers-reduced-motion: reduce) {
    .verdict.late .dot { animation: none; }
  }

  @media (max-width: 40rem) {
    .head { flex-direction: column; align-items: flex-start; gap: .15rem; margin-bottom: 1.25rem; }
    .card table, .card tbody, .card tr, .card td { display: block; }
    .card thead { display: none; }
    .card tr { padding: .875rem 1.125rem; border-top: 1px solid var(--line); }
    .card tr:first-child { border-top: 0; }
    .card td { padding: 0; border: 0; }
    .card td + td { margin-top: .2rem; }
    .card .num { text-align: left; }
    .card td[data-label]::before {
      content: attr(data-label);
      display: inline-block;
      min-width: 6.5rem;
      color: var(--muted);
      font-size: .75rem;
      letter-spacing: .04em;
      text-transform: uppercase;
    }
    .card .rate { font-size: 1rem; }
    .problem td { padding-top: .3rem; }
    .problem td::before { content: none; }
  }
</style>
</head>
<body>
<header class="head">
  <h1>Exchange Tray rate feed</h1>
  <p class="asof">As of <time datetime="${iso(now)}">${clock(now)} UTC</time></p>
</header>

${band}

<section class="card">
${body}
</section>

<ul class="notes">
  <li>Times are UTC. This page reloads itself every 30 seconds.</li>
  <li>A rate that did not move is not written and not sent.</li>
  <li>A pair is checked while an app is connected to it; a pair nobody has watched for a week is dropped.</li>
</ul>
</body>
</html>
`;
}
