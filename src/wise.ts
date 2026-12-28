/**
 * Wise's public rate feed.
 *
 * `api.wise.com/v1/rates/live` answers with the current live quote as one
 * sample. No account and no token are needed.
 */

export type Pair = { from: string; to: string };

export type Quote = {
  from: string;
  to: string;
  /** Units of `to` per one `from`. */
  rate: number;
  /** When Wise made the quote, in Unix seconds. */
  stamp: number;
};

/** A refusal, or an answer that made no sense. The reason is shown as it is. */
export class FeedError extends Error {
  /** Seconds to wait before asking again after a 429, or null for no wait. */
  readonly retryAfter: number | null;

  constructor(message: string, retryAfter: number | null = null) {
    super(message);
    this.name = "FeedError";
    this.retryAfter = retryAfter;
  }
}

// The API host is asked first. The site's own `wise.com/rates/...` addresses are
// fallbacks: they answer a Worker with Cloudflare error 1015 (rate limited) more
// often, but another address can still work when one is refused.
const RATE_ADDRESSES: ((pair: Pair) => string)[] = [
  ({ from, to }) => `https://api.wise.com/v1/rates/live?source=${from}&target=${to}`,
  ({ from, to }) => `https://wise.com/rates/live?source=${from}&target=${to}`,
  ({ from, to }) =>
    `https://wise.com/rates/history+live?source=${from}&target=${to}&length=1&resolution=hourly&unit=day`,
];
const CURRENCIES = "https://api.wise.com/v1/currencies";

/** The addresses tried for one pair, in order. */
function wiseUrls(pair: Pair): string[] {
  return RATE_ADDRESSES.map((address) => address(pair));
}

/** Seconds to wait after a 429: `Retry-After` when Wise sends it, else five minutes. */
const BACKOFF_SECONDS = 300;
const MAX_BACKOFF_SECONDS = 900;

function retryAfterSeconds(header: string | null): number {
  const seconds = Number(header);
  if (header !== null && Number.isFinite(seconds) && seconds > 0) {
    return Math.min(MAX_BACKOFF_SECONDS, Math.max(60, Math.ceil(seconds)));
  }
  return BACKOFF_SECONDS;
}

type Sample = {
  source?: unknown;
  target?: unknown;
  value?: unknown;
  rate?: unknown;
  time?: unknown;
};

/** Milliseconds of a `time` field. The feed sends a number; the API sends ISO text. */
function millis(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return -1;
}

/**
 * The newest sample of a Wise answer.
 *
 * `source` and `target` are checked against the pair that was asked for, so a
 * mis-routed answer is refused instead of shown as another pair's rate.
 */
export function parseWise(body: unknown, pair: Pair): Quote {
  const samples: Sample[] = Array.isArray(body) ? (body as Sample[]) : [body as Sample];
  let newest: Sample | undefined;
  let newestAt = -1;
  for (const sample of samples) {
    if (!sample || typeof sample !== "object") continue;
    const at = millis(sample.time);
    if (at > newestAt) {
      newest = sample;
      newestAt = at;
    }
  }
  if (!newest || newestAt < 0) {
    throw new FeedError("Wise sent no timestamped sample");
  }

  const gotFrom = String(newest.source ?? "").toUpperCase();
  const gotTo = String(newest.target ?? "").toUpperCase();
  if (gotFrom !== pair.from || gotTo !== pair.to) {
    throw new FeedError(`Wise answered for ${gotFrom}/${gotTo}, not ${pair.from}/${pair.to}`);
  }

  const raw = newest.rate ?? newest.value;
  const rate = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(rate) || rate <= 0 || rate > 1e9) {
    throw new FeedError("Wise sent no usable rate");
  }

  return { from: pair.from, to: pair.to, rate, stamp: Math.floor(newestAt / 1000) };
}

/**
 * Ask Wise for one pair, trying each address in turn until one answers.
 *
 * A 429 on any address sets `retryAfter` on the error, so the monitor can wait
 * instead of asking again a minute later.
 */
export async function fetchQuote(pair: Pair, fetcher: typeof fetch): Promise<Quote> {
  let failure = new FeedError("Wise could not be reached");
  let wait: number | null = null;
  for (const url of wiseUrls(pair)) {
    let response: Response;
    try {
      response = await fetcher(url, { headers: { accept: "application/json" } });
    } catch (error) {
      failure = new FeedError(`Wise could not be reached (${(error as Error).message})`);
      continue;
    }
    if (!response.ok) {
      if (response.status === 429) {
        wait = Math.max(wait ?? 0, retryAfterSeconds(response.headers.get("retry-after")));
      }
      failure = new FeedError(`Wise answered HTTP ${response.status}`);
      continue;
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      failure = new FeedError("Wise sent something that is not JSON");
      continue;
    }
    // Wise answered with JSON: a wrong pair or a bad rate is not fixed by
    // asking another address, so that refusal stands.
    return parseWise(body, pair);
  }
  throw new FeedError(failure.message, wait);
}

/** `api.wise.com/v1/currencies`: a JSON array of `{ "code": "AUD", ... }`. */
export function parseCodes(body: unknown): string[] {
  if (!Array.isArray(body)) throw new FeedError("currency list is not an array");
  const codes = new Set<string>();
  for (const entry of body) {
    const code = String((entry as { code?: unknown })?.code ?? "")
      .trim()
      .toUpperCase();
    if (code.length === 3 && /^[A-Z]{3}$/.test(code)) codes.add(code);
  }
  if (codes.size === 0) throw new FeedError("currency list had no usable codes");
  return [...codes].sort();
}

/** Wise's own list of the currencies it trades. */
export async function fetchCodes(fetcher: typeof fetch): Promise<string[]> {
  let response: Response;
  try {
    response = await fetcher(CURRENCIES, { headers: { accept: "application/json" } });
  } catch (error) {
    throw new FeedError(`Wise could not be reached (${(error as Error).message})`);
  }
  if (!response.ok) throw new FeedError(`Wise answered HTTP ${response.status}`);
  try {
    return parseCodes(await response.json());
  } catch (error) {
    if (error instanceof FeedError) throw error;
    throw new FeedError("Wise sent something that is not JSON");
  }
}

/**
 * Whether a new quote is a change the readout can show.
 *
 * Wise quotes six significant digits and the tray shows two or three, so a move
 * in the sixth digit is not a new number for anybody. Comparing at six
 * significant digits keeps a flat market quiet and still catches every change
 * the app can display.
 */
export function isSameRate(a: number, b: number): boolean {
  if (a === b) return true;
  const biggest = Math.max(Math.abs(a), Math.abs(b));
  if (!Number.isFinite(biggest) || biggest <= 0) return false;
  const step = Math.pow(10, Math.floor(Math.log10(biggest)) - 5);
  return Math.round(a / step) === Math.round(b / step);
}
