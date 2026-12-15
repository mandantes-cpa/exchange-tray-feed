import { describe, expect, it } from "vitest";
import { syncAll, type Deps } from "../src/monitor";
import { memoryStore } from "../src/store";
import type { Pair } from "../src/wise";

const PAIR: Pair = { from: "USD", to: "PHP" };
const AT = 1_765_600_000;

function wiseResponse(rate: number, stampSec: number): Response {
  return new Response(
    JSON.stringify([{ source: "USD", target: "PHP", rate, time: stampSec * 1000 }]),
    { headers: { "content-type": "application/json" } },
  );
}

function fakeFetcher(rate: number): { fetcher: typeof fetch; asks: () => number } {
  let asks = 0;
  const fetcher = (async () => {
    asks += 1;
    return wiseResponse(rate, AT);
  }) as unknown as typeof fetch;
  return { fetcher, asks: () => asks };
}

describe("mobile device registration store", () => {
  it("upserts, lists tokens by pair, lists distinct pairs, and removes tokens", () => {
    const s = memoryStore();
    s.upsertDevice("tok-a", PAIR, "android", AT);
    s.upsertDevice("tok-b", PAIR, "android", AT);
    s.upsertDevice("tok-eur", { from: "EUR", to: "USD" }, "android", AT);
    // Refreshing an existing token updates it without adding a duplicate.
    s.upsertDevice("tok-a", PAIR, "android", AT + 60);

    expect(s.deviceTokensForPair(PAIR).sort()).toEqual(["tok-a", "tok-b"]);
    expect(s.devicePairs().map((p) => `${p.from}/${p.to}`).sort()).toEqual([
      "EUR/USD",
      "USD/PHP",
    ]);

    s.removeDevice("tok-b");
    expect(s.deviceTokensForPair(PAIR)).toEqual(["tok-a"]);
  });
});

describe("cron watcher set includes mobile devices", () => {
  it("polls and broadcasts a device-only pair with no open WebSocket", async () => {
    const store = memoryStore();
    store.upsertDevice("tok-a", PAIR, "android", AT);

    // In the Durable Object, sync() unions open sockets (none here) with
    // store.devicePairs() and passes that list to syncAll. That union is the
    // contract under test: a phone-only pair must still be checked.
    const devicePairs = store.devicePairs();
    expect(devicePairs).toEqual([PAIR]);

    const { fetcher, asks } = fakeFetcher(64.12);
    const sent: string[] = [];
    const deps: Deps = {
      store,
      fetcher,
      broadcast: (_pair: Pair, message: string) => sent.push(message),
      now: () => AT,
    };

    const result = await syncAll(deps, devicePairs);

    expect(result).toEqual({ checked: 1, changed: 1 });
    expect(asks()).toBe(1);
    expect(store.quote(PAIR)?.rate).toBe(64.12);
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0] ?? "{}").t).toBe("rate");
  });
});
