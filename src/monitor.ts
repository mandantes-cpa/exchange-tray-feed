import type { Pair, Quote } from "./wise";
import { FeedError, fetchCodes, fetchQuote, isSameRate } from "./wise";
import { keyOf, type Store } from "./store";

/**
 * The monitor: one decision per pair per run.
 *
 * It is plain functions over a store and a fetcher, so the rule that matters —
 * a rate is written and announced only when it changed — can be tested without
 * a network or a Durable Object.
 */

export type Deps = {
  store: Store;
  fetcher: typeof fetch;
  /** Send one message to the apps watching `pair`. */
  broadcast(pair: Pair, message: string): void;
  now(): number;
};

/** A rate a reconnecting app may be given without asking Wise again. */
export const FRESH_SECONDS = 60;
/** A pair nobody has watched for a week is dropped, with its rate. */
export const KEEP_SECONDS = 7 * 24 * 3600;
/** A device that has not registered or received a push in 30 days is dropped. */
export const DEVICE_KEEP_SECONDS = 30 * 24 * 3600;
/** Wise's currency list changes rarely; a week-old copy is still right. */
export const CODES_SECONDS = 7 * 24 * 3600;

export type Check = {
  changed: boolean;
  quote: Quote | null;
  error?: string;
};

/**
 * What every app is told after each cron run, whether or not a rate moved.
 *
 * Without it a flat market and a stopped cron look the same from the app, which
 * would keep a live dot on a number nobody checks any more.
 */
export function checkedMessage(at: number, error: string | null = null): string {
  const message: Record<string, unknown> = { t: "checked", at };
  if (error) message.error = error;
  return JSON.stringify(message);
}

/** What an app is told when a rate changed: one line of JSON, no whitespace. */
export function rateMessage(quote: Quote, previous: number | null): string {
  const message: Record<string, unknown> = {
    t: "rate",
    from: quote.from,
    to: quote.to,
    rate: quote.rate,
    stamp: quote.stamp,
  };
  if (previous !== null) message.prev = previous;
  return JSON.stringify(message);
}

/**
 * Ask Wise once and decide.
 *
 * A refusal from Wise, an older sample than the one stored, or the same rate
 * again all leave storage and the apps alone: none of them is a new number.
 */
export async function checkPair(pair: Pair, deps: Deps): Promise<Check> {
  // A 429 means Wise asked for a pause. Until it ends, do not ask Wise again:
  // the run still counts as a check and keeps the stored reason.
  const now = deps.now();
  const until = deps.store.backoffUntil();
  if (now < until) {
    const key = keyOf(pair);
    const why = deps.store.watched().find((entry) => keyOf(entry.pair) === key)?.error ?? "Wise rate limit";
    deps.store.markChecked(pair, now, why);
    return { changed: false, quote: deps.store.quote(pair), error: why };
  }
  const result = await decide(pair, deps);
  // The status page answers "is the cron running" from this, so it is written
  // even when Wise refused: a failed check still happened.
  deps.store.markChecked(pair, deps.now(), result.error ?? null);
  return result;
}

/** The decision itself, without the record of when it was made. */
async function decide(pair: Pair, deps: Deps): Promise<Check> {
  const previous = deps.store.quote(pair);
  let fresh: Quote;
  try {
    fresh = await fetchQuote(pair, deps.fetcher);
  } catch (error) {
    if (error instanceof FeedError && error.retryAfter !== null) {
      deps.store.setBackoffUntil(deps.now() + error.retryAfter);
    }
    const message = error instanceof FeedError ? error.message : String(error);
    return { changed: false, quote: previous, error: message };
  }

  if (previous && fresh.stamp < previous.stamp) {
    // A late answer for an older sample is not news, and storing it would move
    // the readout backwards.
    return { changed: false, quote: previous, error: "Wise sent an older sample" };
  }

  if (previous && isSameRate(fresh.rate, previous.rate)) {
    // The answer stands as proof the feed is alive; the row keeps its rate and
    // nothing is written for a number that did not move.
    return { changed: false, quote: previous };
  }

  deps.store.writeQuote(fresh);
  deps.broadcast(pair, rateMessage(fresh, previous ? previous.rate : null));
  return { changed: true, quote: fresh };
}

/**
 * The pairs the cron must check: open socket pairs plus registered device
 * pairs. Invalid codes are dropped and duplicates are checked once.
 */
export function watcherPairs(socketPairs: Pair[], devicePairs: Pair[]): Pair[] {
  const seen = new Set<string>();
  const interested: Pair[] = [];
  for (const pair of [...socketPairs, ...devicePairs]) {
    const key = keyOf(pair);
    if (pair.from.length === 3 && pair.to.length === 3 && !seen.has(key)) {
      seen.add(key);
      interested.push(pair);
    }
  }
  return interested;
}

/**
 * The cron run: check each pair an app is watching now, once each.
 *
 * `watching` is what the open sockets ask for. A pair with no socket is not
 * checked at all, so with no app connected the run makes no request and ends at
 * once. Each watched pair is marked as seen here, so a socket that stays open
 * keeps its pair for as long as it asks for it; only a pair nobody has watched
 * for a week is dropped.
 */
export async function syncAll(
  deps: Deps,
  watching: Pair[],
): Promise<{ checked: number; changed: number }> {
  const at = deps.now();
  // Two sockets may watch the same pair; it is still checked once per run.
  const pairs = [...new Map(watching.map((pair) => [keyOf(pair), pair])).values()];
  for (const pair of pairs) deps.store.touch(pair, at);
  deps.store.forget(at - KEEP_SECONDS);
  let changed = 0;
  for (const pair of pairs) {
    const result = await checkPair(pair, deps);
    if (result.error) console.log(`monitor: ${pair.from}/${pair.to}: ${result.error}`);
    if (result.changed) changed += 1;
  }
  return { checked: pairs.length, changed };
}

/**
 * The rate to greet a connecting app with.
 *
 * A stored rate younger than a minute is served as it is. Anything older is
 * checked first, so a long-idle Durable Object does not greet a fresh client
 * with yesterday's number.
 */
export async function greet(pair: Pair, deps: Deps): Promise<Quote | null> {
  const stored = deps.store.quote(pair);
  if (stored && deps.now() - stored.stamp < FRESH_SECONDS) return stored;
  const result = await checkPair(pair, deps);
  if (result.error && !result.quote) throw new FeedError(result.error);
  return result.quote;
}

/** Wise's currency list, refreshed once a week. */
export async function codesFor(store: Store, fetcher: typeof fetch, now: number): Promise<string[]> {
  const cached = store.codes();
  if (cached.list.length > 0 && now - cached.stamp < CODES_SECONDS) return cached.list;
  const list = await fetchCodes(fetcher);
  store.writeCodes(list, now);
  return list;
}

/**
 * What a connecting app is told first: the stored rate, the codes it asked for,
 * and when this pair was last checked.
 *
 * `checked` says the feed sends a message per check. Without it an app that
 * starts while the cron is dead has no way to know that checks exist at all, and
 * would keep a live dot on a number nobody checks.
 */
export function helloMessage(
  quote: Quote | null,
  pair: Pair,
  codes: string[] | null,
  checked = 0,
  error: string | null = null,
): string {
  const message: Record<string, unknown> = { t: "hello", from: pair.from, to: pair.to };
  if (quote) {
    message.rate = quote.rate;
    message.stamp = quote.stamp;
  }
  if (codes) message.codes = codes;
  if (checked > 0) message.checked = checked;
  if (error) message.error = error;
  return JSON.stringify(message);
}

export function codesMessage(codes: string[]): string {
  return JSON.stringify({ t: "codes", list: codes });
}

export function errorMessage(text: string): string {
  return JSON.stringify({ t: "error", message: text });
}
