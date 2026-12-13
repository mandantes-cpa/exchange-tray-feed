import type { Pair, Quote } from "./wise";

/** What the monitor needs from storage. The Durable Object implements it. */
export type Store = {
  /** The last rate accepted for a pair, or null when none was ever stored. */
  quote(pair: Pair): Quote | null;
  /** Store a rate that changed. Unchanged rates are never written. */
  writeQuote(quote: Quote): void;
  /** Every pair a connected app has asked for. */
  pairs(): Pair[];
  /** Record that an app is watching this pair now. */
  touch(pair: Pair, now: number): void;
  /** Drop pairs nobody has asked for since `before`, with their rates. */
  forget(before: number): void;
  /** The currency list Wise published, with when it was read. */
  codes(): { list: string[]; stamp: number };
  writeCodes(list: string[], stamp: number): void;
};

/** The two-table SQLite shape both stores use. */
export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS quote (
     pair TEXT PRIMARY KEY,
     rate REAL NOT NULL,
     stamp INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS watched (
     pair TEXT PRIMARY KEY,
     seen INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS meta (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL
   )`,
];

/** The same store in memory, for tests. */
export function memoryStore(): Store {
  const quotes = new Map<string, Quote>();
  const seen = new Map<string, number>();
  let codes: { list: string[]; stamp: number } = { list: [], stamp: 0 };
  const keyOf = (pair: Pair) => `${pair.from}/${pair.to}`;

  return {
    quote: (pair) => quotes.get(keyOf(pair)) ?? null,
    writeQuote: (quote) => void quotes.set(keyOf(quote), { ...quote }),
    pairs: () => [...seen.keys()].map(parseKey),
    touch: (pair, now) => void seen.set(keyOf(pair), now),
    forget: (before) => {
      for (const [key, at] of seen) {
        if (at >= before) continue;
        seen.delete(key);
        quotes.delete(key);
      }
    },
    codes: () => codes,
    writeCodes: (list, stamp) => void (codes = { list, stamp }),
  };
}

function parseKey(key: string): Pair {
  const [from = "", to = ""] = key.split("/");
  return { from, to };
}
