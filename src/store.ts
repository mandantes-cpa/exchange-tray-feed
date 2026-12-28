import type { Pair, Quote } from "./wise";

/** `USD/PHP`: one string per pair, so the tables need one column. */
export function keyOf(pair: Pair): string {
  return `${pair.from}/${pair.to}`;
}

export function pairOf(key: string): Pair {
  const [from = "", to = ""] = key.split("/");
  return { from, to };
}

/** One watched pair, as the status page shows it. */
export type Watched = {
  pair: Pair;
  /** When an app last asked for this pair, in Unix seconds. */
  seen: number;
  /** When the last check of this pair finished, in Unix seconds; 0 means never. */
  checked: number;
  /** Why the last check failed, or null when it worked. */
  error: string | null;
  /** The last rate accepted for this pair. */
  rate: number | null;
  /** When Wise made that rate. */
  stamp: number | null;
};

/** What the monitor needs from storage. The Durable Object implements it. */
export type Store = {
  /** The last rate accepted for a pair, or null when none was ever stored. */
  quote(pair: Pair): Quote | null;
  /** Store a rate that changed. Unchanged rates are never written. */
  writeQuote(quote: Quote): void;
  /** Record that an app is watching this pair now. */
  touch(pair: Pair, now: number): void;
  /** Record how a check of this pair ended, so the status page can show it. */
  markChecked(pair: Pair, at: number, error: string | null): void;
  /** Every watched pair with its rate and its last check. */
  watched(): Watched[];
  /** Drop pairs nobody has asked for since `before`, with their rates. */
  forget(before: number): void;
  /** The currency list Wise published, with when it was read. */
  codes(): { list: string[]; stamp: number };
  writeCodes(list: string[], stamp: number): void;
  /** Unix seconds before which Wise must not be asked again; 0 when no wait. */
  backoffUntil(): number;
  setBackoffUntil(at: number): void;
  /** Register or refresh a mobile push token for a pair. */
  upsertDevice(token: string, pair: Pair, platform: string, now: number): void;
  /** All FCM tokens registered for one pair. */
  deviceTokensForPair(pair: Pair): string[];
  /** Distinct pairs that registered mobile devices watch. */
  devicePairs(): Pair[];
  /** Refresh a device's last-seen time after a successful push. */
  touchDevice(token: string, now: number): void;
  /** Remove one push token (unregister or an invalid FCM token). */
  removeDevice(token: string): void;
  /** Drop devices that have not been seen since `before`. */
  pruneDevices(before: number): void;
  /** How many push tokens are registered. */
  deviceCount(): number;
};

/** The table shape both stores use. */
export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS quote (
     pair TEXT PRIMARY KEY,
     rate REAL NOT NULL,
     stamp INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS watched (
     pair TEXT PRIMARY KEY,
     seen INTEGER NOT NULL,
     checked INTEGER NOT NULL DEFAULT 0,
     error TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS meta (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS device (
     token TEXT PRIMARY KEY,
     pair TEXT NOT NULL,
     platform TEXT,
     last_seen INTEGER NOT NULL,
     created INTEGER NOT NULL
   )`,
];

/**
 * Columns added after a table was first created.
 *
 * A Worker that is already deployed keeps its tables, so `CREATE TABLE IF NOT
 * EXISTS` cannot add a column. These run on every start and fail harmlessly on a
 * fresh database.
 */
export const MIGRATIONS = [
  "ALTER TABLE watched ADD COLUMN checked INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE watched ADD COLUMN error TEXT",
];

/** The same store in memory, for tests. */
export function memoryStore(): Store {
  const quotes = new Map<string, Quote>();
  const seen = new Map<string, number>();
  const checks = new Map<string, { at: number; error: string | null }>();
  const devices = new Map<
    string,
    { pair: Pair; platform: string; last_seen: number; created: number }
  >();
  let codes: { list: string[]; stamp: number } = { list: [], stamp: 0 };
  let retryAt = 0;

  return {
    quote: (pair) => quotes.get(keyOf(pair)) ?? null,
    writeQuote: (quote) => void quotes.set(keyOf(quote), { ...quote }),
    touch: (pair, now) => void seen.set(keyOf(pair), now),
    markChecked: (pair, at, error) => void checks.set(keyOf(pair), { at, error }),
    watched: () =>
      [...seen.entries()].map(([key, at]) => {
        const pair = pairOf(key);
        const quote = quotes.get(key) ?? null;
        const check = checks.get(key);
        return {
          pair,
          seen: at,
          checked: check?.at ?? 0,
          error: check?.error ?? null,
          rate: quote?.rate ?? null,
          stamp: quote?.stamp ?? null,
        };
      }),
    forget: (before) => {
      for (const [key, at] of seen) {
        if (at >= before) continue;
        seen.delete(key);
        quotes.delete(key);
        checks.delete(key);
      }
    },
    codes: () => codes,
    writeCodes: (list, stamp) => void (codes = { list, stamp }),
    backoffUntil: () => retryAt,
    setBackoffUntil: (at) => void (retryAt = at),
    upsertDevice: (token, pair, platform, now) => {
      const existing = devices.get(token);
      devices.set(token, {
        pair: { ...pair },
        platform,
        last_seen: now,
        created: existing?.created ?? now,
      });
    },
    deviceTokensForPair: (pair) => {
      const key = keyOf(pair);
      return [...devices.entries()]
        .filter(([, d]) => keyOf(d.pair) === key)
        .map(([token]) => token);
    },
    devicePairs: () => {
      const seenPairs = new Set<string>();
      const out: Pair[] = [];
      for (const d of devices.values()) {
        const k = keyOf(d.pair);
        if (!seenPairs.has(k)) {
          seenPairs.add(k);
          out.push({ ...d.pair });
        }
      }
      return out;
    },
    touchDevice: (token, now) => {
      const existing = devices.get(token);
      if (existing) devices.set(token, { ...existing, last_seen: now });
    },
    removeDevice: (token) => void devices.delete(token),
    pruneDevices: (before) => {
      for (const [token, device] of devices) {
        if (device.last_seen < before) devices.delete(token);
      }
    },
    deviceCount: () => devices.size,
  };
}
