import { statusPage } from "./page";
import type { Env, StatusSnapshot } from "./rates";
import { Rates, type Snapshot } from "./rates";

export { Rates };
export type { Env };

/** `/v1/<key>/ws` live, `/rate` one answer, `/register` mobile push, `/status` page. */
const ROUTE = /^\/v1\/([A-Za-z0-9_-]{16,128})\/(ws|rate|status|register)$/;
const CODE = /^[A-Z]{3}$/;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handle(request, env);
  },

  /**
   * The monitor, once a minute.
   *
   * The rate work happens in the Durable Object, which holds the stored rates
   * and the open connections. With no app connected it has no pair to check and
   * the run ends at once.
   */
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    if (!env.FEED_KEY) return;
    await env.RATES.getByName("rates").sync();
  },
};

export async function handle(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname === "/" || url.pathname === "/index.html") {
    return new Response(STATUS_PAGE, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  }

  const route = ROUTE.exec(url.pathname);
  if (!route) return answer(404, "not found");

  // No key means nobody may use the feed: an open address that spends the
  // account's free quota is not a good default.
  const secret = env.FEED_KEY;
  if (!secret) return answer(503, "feed key is not set");
  if (!sameSecret(route[1] ?? "", secret)) return answer(401, "wrong key");

  const stub = env.RATES.getByName("rates");

  // The status page: the watched pairs and when each was last checked, so the
  // cron can be confirmed without Cloudflare's logs. It sits behind the same key
  // as everything else, because the pairs are nobody else's business.
  if (route[2] === "status") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return answer(405, "method not allowed");
    }
    const status: StatusSnapshot = await stub.status();
    return new Response(statusPage(status), {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  }

  // Mobile push registration. The pair/token arrive as JSON, not query params,
  // so this is handled before the shared query-based from/to validation below.
  if (route[2] === "register") {
    if (request.method !== "POST") return answer(405, "method not allowed");
    let body: { token?: unknown; from?: unknown; to?: unknown; platform?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return answer(400, "invalid JSON body");
    }
    const token = typeof body.token === "string" ? body.token.trim() : "";
    const regFrom = (typeof body.from === "string" ? body.from : "").toUpperCase();
    const regTo = (typeof body.to === "string" ? body.to : "").toUpperCase();
    const platform = typeof body.platform === "string" ? body.platform.slice(0, 24) : "android";
    if (token.length < 8 || token.length > 4096) return answer(400, "invalid token");
    if (!CODE.test(regFrom) || !CODE.test(regTo)) {
      return answer(400, "from and to must be three-letter currency codes");
    }
    if (regFrom === regTo) return answer(400, "from and to are the same currency");

    await stub.registerDevice(token, regFrom, regTo, platform);
    return new Response(JSON.stringify({ ok: true }), {
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  }

  const from = (url.searchParams.get("from") ?? "").toUpperCase();
  const to = (url.searchParams.get("to") ?? "").toUpperCase();
  if (!CODE.test(from) || !CODE.test(to)) {
    return answer(400, "from and to must be three-letter currency codes");
  }
  if (from === to) return answer(400, "from and to are the same currency");

  if (route[2] === "rate") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return answer(405, "method not allowed");
    }
    const snapshot: Snapshot = await stub.snapshot({ from, to });
    return new Response(`${JSON.stringify(snapshot)}\n`, {
      status: snapshot.rate === null ? 404 : 200,
      headers: {
        "content-type": "application/json",
        // The answer must never be cached by Cloudflare and hide a change.
        "cache-control": "no-store",
      },
    });
  }

  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return answer(426, "this address is a WebSocket; send an Upgrade: websocket header");
  }
  // The address is passed on as it is: the Durable Object reads from and to,
  // and the runtime hands it the upgrade.
  return stub.fetch(request);
}

/** Compare without letting the length of a guess show through byte by byte. */
export function sameSecret(given: string, secret: string): boolean {
  if (given.length !== secret.length) return false;
  let difference = 0;
  for (let index = 0; index < given.length; index += 1) {
    difference |= given.charCodeAt(index) ^ secret.charCodeAt(index);
  }
  return difference === 0;
}


function answer(status: number, text: string): Response {
  return new Response(`${text}\n`, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

const STATUS_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Exchange Tray rate feed</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; margin: 3rem auto; max-width: 36rem; padding: 0 1rem; color: #1b1b1b; }
  code { background: #f1f1f1; padding: .1em .3em; border-radius: .2em; }
  p.lead { font-size: 1.1rem; }
  li { margin: .4rem 0; }
</style>
</head>
<body>
<h1>Exchange Tray rate feed</h1>
<p class="lead">This Worker is running. It watches the Wise mid-market rate for Exchange Tray
and tells the app when the rate changed.</p>
<ul>
  <li>Live: <code>wss://&lt;this host&gt;/v1/&lt;key&gt;/ws?from=USD&amp;to=PHP</code></li>
  <li>One answer: <code>/v1/&lt;key&gt;/rate?from=USD&amp;to=PHP</code></li>
  <li>Status of the cron and the watched pairs: <code>/v1/&lt;key&gt;/status</code></li>
</ul>
<p>A check runs once a minute while an app is connected. A rate that did not move is not
written and not sent, so the app's readout changes only when the number changes.</p>
</body>
</html>
`;
