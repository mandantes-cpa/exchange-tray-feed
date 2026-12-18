import { DurableObject } from "cloudflare:workers";
import {
  checkedMessage,
  checkPair,
  codesFor,
  DEVICE_KEEP_SECONDS,
  errorMessage,
  greet,
  helloMessage,
  codesMessage,
  syncAll,
  watcherPairs,
  type Deps,
} from "./monitor";
import { MIGRATIONS, SCHEMA, type Store, type Watched } from "./store";
import type { Pair, Quote } from "./wise";
import { parseServiceAccount, sendFcmToDevices, toFcmData } from "./push";

/** One watched pair, as the status page answers it. */
export type StatusRow = {
  pair: string;
  seen: number;
  checked: number;
  error: string | null;
  rate: number | null;
  stamp: number | null;
};

export type StatusSnapshot = {
  now: number;
  connections: number;
  /** Registered push devices; absent in older callers and treated as zero. */
  devices?: number;
  pairs: StatusRow[];
};

/** One stored rate, as `/rate` answers it. */
export type Snapshot = { from: string; to: string; rate: number | null; stamp?: number };

export interface Env {
  /** The one Durable Object that holds every rate and every connection. */
  RATES: DurableObjectNamespace<Rates>;
  /** The secret part of every rate address. Set with `wrangler secret put FEED_KEY`. */
  FEED_KEY?: string;
  /** Full FCM service-account JSON for Android data push. Set via `wrangler secret put FCM_SERVICE_ACCOUNT`. */
  FCM_SERVICE_ACCOUNT?: string;
}

/** `USD/PHP`: one string per pair, so the tables need one column. */
function keyOf(pair: Pair): string {
  return `${pair.from}/${pair.to}`;
}

function pairOf(key: string): Pair {
  const [from = "", to = ""] = key.split("/");
  return { from, to };
}

function now(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * The monitor and the connection point, in one object.
 *
 * SQLite holds the last rate of each watched pair. The cron trigger calls
 * `sync()` once a minute; a changed rate is written and sent to the apps
 * watching that pair. Nothing is written and nothing is sent while a rate holds
 * still. The WebSockets are accepted with `ctx.acceptWebSocket`, so the object
 * sleeps while the apps wait and wakes only for a message or a change.
 */
export class Rates extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    for (const statement of SCHEMA) this.sql.exec(statement);
    // A table created before the status page lacks two columns; a fresh one has
    // them, and these statements then fail and are ignored.
    for (const statement of MIGRATIONS) {
      try {
        this.sql.exec(statement);
      } catch {
        // The column is already there.
      }
    }
  }

  /** One cron run: check each pair an open socket is watching once. */
  async sync(): Promise<{ checked: number; changed: number }> {
    // Open sockets (PC / extension) plus registered mobile devices. Phones hold
    // no persistent socket, so without unioning device pairs a phone-only feed
    // would see no watcher, poll no Wise pair, and have nothing to push.
    const store = this.store();
    // Drop devices that stopped registering and never received a push for a
    // month, so stale or fake tokens do not poll Wise forever.
    store.pruneDevices(now() - DEVICE_KEEP_SECONDS);
    const interested = watcherPairs(this.watching(), store.devicePairs());
    const result = await syncAll(this.deps(), interested);
    // Every run says so, even when no rate moved: the app needs a heartbeat to
    // tell a quiet market from a stopped cron. It costs nothing extra, because
    // the object is awake for this run and the message is a few bytes.
    this.send(checkedMessage(now()));
    if (result.changed > 0) {
      console.log(`sync: ${result.changed} of ${result.checked} pairs changed`);
    }
    return result;
  }

  /** What the status page shows: the pairs, their rates and their last check. */
  async status(): Promise<StatusSnapshot> {
    const deps = this.deps();
    return {
      now: deps.now(),
      connections: this.ctx.getWebSockets().length,
      devices: deps.store.deviceCount(),
      pairs: deps.store.watched().map((row: Watched) => ({
        pair: `${row.pair.from}/${row.pair.to}`,
        seen: row.seen,
        checked: row.checked,
        error: row.error,
        rate: row.rate,
        stamp: row.stamp,
      })),
    };
  }

  /** The latest rate for one pair, for `GET /v1/<key>/rate`. */
  async snapshot(pair: Pair): Promise<Snapshot> {
    const stored = this.deps().store.quote(pair);
    if (!stored) return { from: pair.from, to: pair.to, rate: null };
    return { from: stored.from, to: stored.to, rate: stored.rate, stamp: stored.stamp };
  }

  /** Mobile push registration, forwarded from the authenticated /register route. */
  async registerDevice(token: string, from: string, to: string, platform: string): Promise<{ ok: true }> {
    // Push is optional. With no usable service account, registration is a no-op
    // and must not add a device watcher for the cron to poll.
    if (!parseServiceAccount(this.env.FCM_SERVICE_ACCOUNT)) return { ok: true };
    const pair = { from, to };
    const at = now();
    const store = this.store();
    store.upsertDevice(token, pair, platform || "android", at);
    // Keep the pair in the cron's watched/retention set even with no open socket,
    // so a phone-only user is still polled and pushed while its device is registered.
    store.touch(pair, at);
    return { ok: true };
  }

  /** A WebSocket handshake, forwarded here by the Worker after the key check. */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const pair = {
      from: (url.searchParams.get("from") ?? "").toUpperCase(),
      to: (url.searchParams.get("to") ?? "").toUpperCase(),
    };
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected a WebSocket upgrade\n", { status: 426 });
    }

    const deps = this.deps();
    deps.store.touch(pair, deps.now());

    // The first answer: the stored rate when it is fresh, otherwise one check.
    let quote: Quote | null = null;
    let failure: string | null = null;
    try {
      quote = await greet(pair, deps);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }

    let codes: string[] | null = null;
    if (url.searchParams.get("codes") === "1") {
      try {
        codes = await codesFor(deps.store, deps.fetcher, deps.now());
      } catch (error) {
        console.log(`codes: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    // When this pair was last checked, so an app that connects while the cron is
    // dead learns that checks are expected at all.
    const row = deps.store
      .watched()
      .find((entry) => entry.pair.from === pair.from && entry.pair.to === pair.to);

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ pair: keyOf(pair) });
    server.send(helloMessage(quote, pair, codes, row?.checked ?? 0));
    if (failure) server.send(errorMessage(failure));

    return new Response(null, { status: 101, webSocket: client });
  }

  /** The app asks for the currency list, or nothing else is expected of it. */
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    let parsed: { t?: unknown };
    try {
      parsed = JSON.parse(message) as { t?: unknown };
    } catch {
      return;
    }
    if (parsed.t !== "codes") return;
    try {
      const deps = this.deps();
      const codes = await codesFor(deps.store, deps.fetcher, deps.now());
      ws.send(codesMessage(codes));
    } catch (error) {
      ws.send(errorMessage(error instanceof Error ? error.message : String(error)));
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    // The runtime answers Close frames itself; this only keeps the handshake tidy.
    if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) {
      ws.close(code, reason);
    } else {
      ws.close();
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    ws.close(1011, "connection error");
  }

  /** The pairs the open sockets watch now, which is everything the cron checks. */
  private watching(): Pair[] {
    const pairs: Pair[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = ws.deserializeAttachment() as { pair?: string } | null;
      const pair = pairOf(attachment?.pair ?? "");
      if (pair.from.length === 3 && pair.to.length === 3) pairs.push(pair);
    }
    return pairs;
  }

  private deps(): Deps {
    return {
      store: this.store(),
      fetcher: fetch,
      broadcast: (pair, message) => this.broadcast(pair, message),
      now,
    };
  }

  /** Send one message to the apps watching `pair`, and to nobody else. */
  private broadcast(pair: Pair, message: string): void {
    // Existing open-WebSocket fan-out (PC tray app / browser extension).
    this.send(message, pair);
    // Registered Android devices have no open socket: deliver the same change
    // over FCM. Fire-and-forget so push can never block or fail the monitor.
    void this.pushToDevices(pair, message).catch((error) => {
      console.log(`push: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /** Deliver a rate-change message to registered FCM devices; prune dead tokens. */
  private async pushToDevices(pair: Pair, message: string): Promise<void> {
    const serviceAccountJson = this.env.FCM_SERVICE_ACCOUNT;
    if (!serviceAccountJson) return; // push unconfigured; WS/rate/cron unaffected
    const tokens = this.store().deviceTokensForPair(pair);
    if (tokens.length === 0) return;

    let data: Record<string, string>;
    try {
      data = toFcmData(message);
    } catch {
      return;
    }

    const result = await sendFcmToDevices({
      serviceAccountJson,
      tokens,
      data,
      fetcher: fetch,
      log: (m) => console.log(m),
    });
    const store = this.store();
    const at = now();
    for (const token of result.deliveredTokens) store.touchDevice(token, at);
    for (const token of result.invalidTokens) store.removeDevice(token);
    if (result.deliveredTokens.length > 0) {
      console.log(
        `fcm sent tokens=${result.deliveredTokens.length} invalid=${result.invalidTokens.length}`,
      );
    }
  }

  /**
   * Send one message to the open sockets, or to those watching `pair` only.
   *
   * A socket that has gone away is dropped by the runtime; one failed send must
   * not stop the others.
   */
  private send(message: string, pair?: Pair): void {
    const key = pair ? keyOf(pair) : null;
    for (const ws of this.ctx.getWebSockets()) {
      if (key) {
        const attachment = ws.deserializeAttachment() as { pair?: string } | null;
        if (attachment?.pair !== key) continue;
      }
      try {
        ws.send(message);
      } catch {
        // Ignored on purpose: see above.
      }
    }
  }

  /** The SQLite store, and the only place the tables are read or written. */
  private store(): Store {
    const sql = this.sql;
    return {
      quote(pair) {
        const row = sql
          .exec<{ rate: number; stamp: number }>(
            "SELECT rate, stamp FROM quote WHERE pair = ?",
            keyOf(pair),
          )
          .toArray()[0];
        return row ? { from: pair.from, to: pair.to, rate: row.rate, stamp: row.stamp } : null;
      },
      writeQuote(quote) {
        sql.exec(
          `INSERT INTO quote (pair, rate, stamp) VALUES (?, ?, ?)
           ON CONFLICT (pair) DO UPDATE SET rate = excluded.rate, stamp = excluded.stamp`,
          keyOf(quote),
          quote.rate,
          quote.stamp,
        );
      },
      touch(pair, at) {
        sql.exec(
          `INSERT INTO watched (pair, seen) VALUES (?, ?)
           ON CONFLICT (pair) DO UPDATE SET seen = excluded.seen`,
          keyOf(pair),
          at,
        );
      },
      markChecked(pair, at, error) {
        sql.exec(
          "UPDATE watched SET checked = ?, error = ? WHERE pair = ?",
          at,
          error,
          keyOf(pair),
        );
      },
      watched() {
        return sql
          .exec<{
            pair: string;
            seen: number;
            checked: number;
            error: string | null;
            rate: number | null;
            stamp: number | null;
          }>(
            `SELECT w.pair, w.seen, w.checked, w.error, q.rate, q.stamp
               FROM watched w LEFT JOIN quote q ON q.pair = w.pair
              ORDER BY w.pair`,
          )
          .toArray()
          .map((row) => ({
            pair: pairOf(row.pair),
            seen: row.seen,
            checked: row.checked,
            error: row.error,
            rate: row.rate,
            stamp: row.stamp,
          }));
      },
      forget(before) {
        sql.exec("DELETE FROM quote WHERE pair IN (SELECT pair FROM watched WHERE seen < ?)", before);
        sql.exec("DELETE FROM watched WHERE seen < ?", before);
      },
      codes() {
        const rows = sql
          .exec<{ key: string; value: string }>(
            "SELECT key, value FROM meta WHERE key IN ('codes', 'codes_at')",
          )
          .toArray();
        const list = rows.find((row) => row.key === "codes")?.value;
        const stamp = rows.find((row) => row.key === "codes_at")?.value;
        try {
          return { list: list ? (JSON.parse(list) as string[]) : [], stamp: Number(stamp) || 0 };
        } catch {
          return { list: [], stamp: 0 };
        }
      },
      writeCodes(list, stamp) {
        sql.exec(
          `INSERT INTO meta (key, value) VALUES ('codes', ?)
           ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
          JSON.stringify(list),
        );
        sql.exec(
          `INSERT INTO meta (key, value) VALUES ('codes_at', ?)
           ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
          String(stamp),
        );
      },
      upsertDevice(token, pair, platform, at) {
        sql.exec(
          `INSERT INTO device (token, pair, platform, last_seen, created)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (token) DO UPDATE SET
             pair = excluded.pair,
             platform = excluded.platform,
             last_seen = excluded.last_seen`,
          token,
          keyOf(pair),
          platform,
          at,
          at,
        );
      },
      deviceTokensForPair(pair) {
        return sql
          .exec<{ token: string }>("SELECT token FROM device WHERE pair = ?", keyOf(pair))
          .toArray()
          .map((row) => row.token);
      },
      devicePairs() {
        return sql
          .exec<{ pair: string }>("SELECT DISTINCT pair FROM device")
          .toArray()
          .map((row) => pairOf(row.pair));
      },
      touchDevice(token, at) {
        sql.exec("UPDATE device SET last_seen = ? WHERE token = ?", at, token);
      },
      removeDevice(token) {
        sql.exec("DELETE FROM device WHERE token = ?", token);
      },
      pruneDevices(before) {
        sql.exec("DELETE FROM device WHERE last_seen < ?", before);
      },
      deviceCount() {
        return (
          sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM device").toArray()[0]?.count ?? 0
        );
      },
    };
  }
}
