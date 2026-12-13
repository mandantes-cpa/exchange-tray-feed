import type { Pair, Quote } from "./wise";
import { FeedError, fetchCodes, fetchQuote, isSameRate } from "./wise";
import type { Store } from "./store";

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
/** Wise's currency list changes rarely; a week-old copy is still right. */
export const CODES_SECONDS = 7 * 24 * 3600;

export type Check = {
  changed: boolean;
  quote: Quote | null;
  error?: string;
};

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
 * The cron run: check every watched pair, once each.
 *
 * With no app connected there are no pairs, so this makes no request at all
 * and the run is over at once.
 */
export async function syncAll(deps: Deps): Promise<{ checked: number; changed: number }> {
  deps.store.forget(deps.now() - KEEP_SECONDS);
  const pairs = deps.store.pairs();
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

/** What a connecting app is told first: the stored rate, and the codes it asked for. */
export function helloMessage(quote: Quote | null, pair: Pair, codes: string[] | null): string {
  const message: Record<string, unknown> = { t: "hello", from: pair.from, to: pair.to };
  if (quote) {
    message.rate = quote.rate;
    message.stamp = quote.stamp;
  }
  if (codes) message.codes = codes;
  return JSON.stringify(message);
}

export function codesMessage(codes: string[]): string {
  return JSON.stringify({ t: "codes", list: codes });
}

export function errorMessage(text: string): string {
  return JSON.stringify({ t: "error", message: text });
}
