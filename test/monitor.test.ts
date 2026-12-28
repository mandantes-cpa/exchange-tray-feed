import { describe, expect, it } from "vitest";
import {
  checkedMessage,
  checkPair,
  codesFor,
  greet,
  helloMessage,
  syncAll,
  type Deps,
} from "../src/monitor";
import { memoryStore } from "../src/store";
import { fetchQuote, isSameRate, parseCodes, parseWise } from "../src/wise";

const PAIR = { from: "USD", to: "PHP" };
const AT = 1_765_600_000;

/** A Wise answer with one hourly sample, shaped like the real feed. */
function wiseBody(rate: number, stamp = AT * 1000): string {
  return JSON.stringify([
    { source: "USD", target: "PHP", value: 1, time: stamp - 60_000 },
    { source: "USD", target: "PHP", rate, time: stamp },
  ]);
}

/** A fetcher that answers the Wise rate call with `body`, and counts the asks. */
function fakeFetcher(body: () => string | Promise<string>): { fetch: typeof fetch; asks: () => number } {
  let asks = 0;
  const fetcher = (async (input: string | URL | Request) => {
    if (String(input).includes("/v1/currencies")) {
      return new Response(JSON.stringify([{ code: "USD" }, { code: "PHP" }]));
    }
    asks += 1;
    return new Response(await body(), { headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { fetch: fetcher, asks: () => asks };
}

function deps(body: () => string | Promise<string>, clock = () => AT): Deps & {
  sent: string[];
  asks: () => number;
} {
  const store = memoryStore();
  store.touch(PAIR, AT);
  const fetcher = fakeFetcher(body);
  const sent: string[] = [];
  return {
    store,
    fetcher: fetcher.fetch,
    broadcast: (_pair, message) => sent.push(message),
    now: clock,
    sent,
    asks: fetcher.asks,
  };
}

describe("the monitor", () => {
  it("stores and announces a rate the first time it sees one", async () => {
    const d = deps(() => wiseBody(64.12));
    const result = await checkPair(PAIR, d);

    expect(result.changed).toBe(true);
    expect(d.store.quote(PAIR)?.rate).toBe(64.12);
    expect(d.sent).toHaveLength(1);
    expect(JSON.parse(d.sent[0] ?? "{}")).toEqual({
      t: "rate",
      from: "USD",
      to: "PHP",
      rate: 64.12,
      stamp: AT,
    });
  });

  it("says nothing and writes nothing while the rate holds still", async () => {
    const d = deps(() => wiseBody(64.12));
    await checkPair(PAIR, d);
    d.sent.length = 0;

    const again = await checkPair(PAIR, d);
    expect(again.changed).toBe(false);
    expect(d.sent).toHaveLength(0);
    expect(d.store.quote(PAIR)?.stamp).toBe(AT);
  });

  it("ignores a move too small for the readout to show", async () => {
    const d = deps(() => wiseBody(64.12));
    await checkPair(PAIR, d);
    d.sent.length = 0;

    const tiny = await checkPair(PAIR, { ...d, fetcher: fakeFetcher(() => wiseBody(64.12001)).fetch });
    expect(tiny.changed).toBe(false);
    expect(d.sent).toHaveLength(0);
  });

  it("announces a move with the previous rate, so the arrow has a direction", async () => {
    const d = deps(() => wiseBody(64.12));
    await checkPair(PAIR, d);
    d.sent.length = 0;

    const moved = await checkPair(PAIR, { ...d, fetcher: fakeFetcher(() => wiseBody(64.35)).fetch });
    expect(moved.changed).toBe(true);
    expect(JSON.parse(d.sent[0] ?? "{}").prev).toBe(64.12);
  });

  it("reads the single live answer from api.wise.com", () => {
    expect(parseWise({ source: "USD", target: "PHP", value: 64.25, time: AT * 1000 }, PAIR)).toEqual({
      from: "USD",
      to: "PHP",
      rate: 64.25,
      stamp: AT,
    });
  });

  it("refuses an answer for another pair", () => {
    expect(() => parseWise([{ source: "EUR", target: "USD", rate: 1.1, time: AT * 1000 }], PAIR)).toThrow(
      /not USD\/PHP/,
    );
  });

  it("refuses a rate that is not usable", () => {
    expect(() => parseWise([{ source: "USD", target: "PHP", rate: 0, time: AT * 1000 }], PAIR)).toThrow(
      /no usable rate/,
    );
    expect(() => parseWise([], PAIR)).toThrow(/no timestamped sample/);
  });

  it("uses the next Wise address when the first one fails", async () => {
    const asked: string[] = [];
    const fetcher = (async (input: string | URL | Request) => {
      asked.push(String(input));
      if (asked.length === 1) return new Response("error code: 1015", { status: 429 });
      return new Response(wiseBody(64.12), { headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const quote = await fetchQuote(PAIR, fetcher);
    expect(quote.rate).toBe(64.12);
    expect(asked).toHaveLength(2);
    expect(asked[0]).toContain("api.wise.com/v1/rates/live");
    expect(asked[1]).toContain("wise.com/rates/live");
  });

  it("backs off after a 429 instead of asking every minute", async () => {
    let asks = 0;
    const limited = deps(() => wiseBody(64.12));
    await checkPair(PAIR, limited);
    const clock = { now: AT + 60 };
    const d = {
      ...limited,
      now: () => clock.now,
      fetcher: (async () => {
        asks += 1;
        return new Response("error code: 1015", { status: 429 });
      }) as unknown as typeof fetch,
    };
    const first = await checkPair(PAIR, d);
    expect(first.error).toMatch(/HTTP 429/);
    expect(d.store.backoffUntil()).toBe(AT + 60 + 300);
    const afterFirst = asks;

    clock.now += 60;
    const waiting = await checkPair(PAIR, d);
    expect(waiting.changed).toBe(false);
    expect(asks).toBe(afterFirst);
    // The error and the old rate stay as they were while waiting.
    expect(d.store.watched()[0]?.error).toMatch(/HTTP 429/);
    expect(d.store.quote(PAIR)?.rate).toBe(64.12);
  });

  it("honors a Retry-After header on a 429", async () => {
    const fetcher = (async () =>
      new Response("slow down", {
        status: 429,
        headers: { "retry-after": "120" },
      })) as unknown as typeof fetch;
    await expect(fetchQuote(PAIR, fetcher)).rejects.toMatchObject({
      message: "Wise answered HTTP 429",
      retryAfter: 120,
    });
  });

  it("keeps the stored rate when Wise refuses", async () => {
    const d = deps(() => wiseBody(64.12));
    await checkPair(PAIR, d);
    d.sent.length = 0;

    const broken = await checkPair(PAIR, {
      ...d,
      fetcher: fakeFetcher(() => {
        throw new Error("offline");
      }).fetch,
    });
    expect(broken.changed).toBe(false);
    expect(broken.error).toMatch(/could not be reached/);
    expect(d.store.quote(PAIR)?.rate).toBe(64.12);
    expect(d.sent).toHaveLength(0);
  });

  it("does not move the number back to an older sample", async () => {
    const d = deps(() => wiseBody(64.12));
    await checkPair(PAIR, d);

    const late = await checkPair(PAIR, {
      ...d,
      fetcher: fakeFetcher(() => wiseBody(63.0, (AT - 600) * 1000)).fetch,
    });
    expect(late.changed).toBe(false);
    expect(late.error).toMatch(/older sample/);
    expect(d.store.quote(PAIR)?.rate).toBe(64.12);
  });

  it("checks each watched pair once per run", async () => {
    const d = deps(() => wiseBody(64.12));
    await syncAll(d, [PAIR, { from: "EUR", to: "USD" }]);
    expect(d.asks()).toBe(2);
  });

  it("checks a pair once even when two sockets watch it", async () => {
    const d = deps(() => wiseBody(64.12));
    await syncAll(d, [PAIR, { ...PAIR }]);
    expect(d.asks()).toBe(1);
  });

  it("does no work at all with no app connected", async () => {
    const d = deps(() => wiseBody(64.12));
    const result = await syncAll(d, []);
    expect(result).toEqual({ checked: 0, changed: 0 });
    expect(d.asks()).toBe(0);
  });

  it("stops asking Wise as soon as no socket watches the pair", async () => {
    const d = deps(() => wiseBody(64.12));
    await syncAll(d, [PAIR]);
    const asked = d.asks();

    const idle = await syncAll({ ...d, now: () => AT + 60 }, []);
    expect(idle).toEqual({ checked: 0, changed: 0 });
    expect(d.asks()).toBe(asked);
    expect(d.store.watched()[0]?.checked).toBe(AT);
  });

  it("drops a pair nobody has watched for a week", async () => {
    const d = deps(() => wiseBody(64.12));
    await checkPair(PAIR, d);
    await syncAll({ ...d, now: () => AT + 7 * 24 * 3600 + 1 }, []);
    expect(d.store.watched()).toHaveLength(0);
    expect(d.store.quote(PAIR)).toBeNull();
  });

  it("keeps a pair past the week while a socket still watches it", async () => {
    const d = deps(() => wiseBody(64.12));
    const result = await syncAll({ ...d, now: () => AT + 7 * 24 * 3600 + 30 }, [PAIR]);
    expect(result).toEqual({ checked: 1, changed: 1 });
    expect(d.store.watched()).toHaveLength(1);
  });

  it("says a check happened even when no rate moved", () => {
    expect(JSON.parse(checkedMessage(AT))).toEqual({ t: "checked", at: AT });
    expect(JSON.parse(checkedMessage(AT, "Wise answered HTTP 429"))).toEqual({
      t: "checked",
      at: AT,
      error: "Wise answered HTTP 429",
    });
  });

  it("tells a new app that checks are expected, and when the last one was", () => {
    const quote = { from: "USD", to: "PHP", rate: 64.12, stamp: AT };
    expect(JSON.parse(helloMessage(quote, PAIR, null, AT))).toEqual({
      t: "hello",
      from: "USD",
      to: "PHP",
      rate: 64.12,
      stamp: AT,
      checked: AT,
    });
    // A pair never checked, or a feed that keeps no record, says nothing.
    expect(JSON.parse(helloMessage(null, PAIR, null, 0))).not.toHaveProperty("checked");
    expect(JSON.parse(helloMessage(quote, PAIR, null, AT, "Wise answered HTTP 429")).error).toBe(
      "Wise answered HTTP 429",
    );
  });

  it("greets a fresh client from storage without asking Wise", async () => {
    const d = deps(() => wiseBody(64.12));
    await checkPair(PAIR, d);
    const before = d.asks();
    const quote = await greet(PAIR, d);
    expect(quote?.rate).toBe(64.12);
    expect(d.asks()).toBe(before);
  });

  it("checks before greeting when the stored rate is a minute old", async () => {
    const d = deps(() => wiseBody(64.12));
    await checkPair(PAIR, d);
    const quote = await greet(PAIR, { ...d, now: () => AT + 120 });
    expect(quote?.rate).toBe(64.12);
  });

  it("reads the currency list once and then keeps it", async () => {
    const d = deps(() => wiseBody(64.12));
    const first = await codesFor(d.store, d.fetcher, AT);
    expect(first).toEqual(["PHP", "USD"]);
    const again = await codesFor(d.store, d.fetcher, AT + 60);
    expect(again).toEqual(first);
  });
});

describe("the small rules", () => {
  it("treats a fifth-decimal move as no move", () => {
    expect(isSameRate(64.120001, 64.12)).toBe(true);
    expect(isSameRate(64.1200014, 64.12)).toBe(true);
    expect(isSameRate(64.1201, 64.12)).toBe(false);
    // Six significant digits, so a tiny rate is compared finely too.
    expect(isSameRate(0.0001234, 0.0001231)).toBe(false);
    expect(isSameRate(0.000123400004, 0.0001234)).toBe(true);
  });

  it("keeps only three-letter codes from Wise's list", () => {
    const codes = parseCodes([
      { code: "usd" },
      { code: "PHP" },
      { code: "TOOLONG" },
      { code: "" },
      { code: "USD" },
    ]);
    expect(codes).toEqual(["PHP", "USD"]);
  });
});

describe("the record of the checks", () => {
  it("notes when a check finished", async () => {
    const d = deps(() => wiseBody(64.12));
    await checkPair(PAIR, d);

    const row = d.store.watched()[0];
    expect(row?.pair).toEqual(PAIR);
    expect(row?.checked).toBe(AT);
    expect(row?.error).toBeNull();
    expect(row?.rate).toBe(64.12);
  });

  it("notes why a check failed, and still notes when it happened", async () => {
    const d = deps(() => {
      throw new Error("the network is down");
    });
    const result = await checkPair(PAIR, d);

    expect(result.changed).toBe(false);
    const row = d.store.watched()[0];
    expect(row?.checked).toBe(AT);
    expect(row?.error).toBeTruthy();
    expect(row?.rate).toBeNull();
  });
});
