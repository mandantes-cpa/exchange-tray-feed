import { describe, expect, it } from "vitest";
import { statusPage } from "../src/page";
import type { StatusSnapshot } from "../src/rates";

const NOW = 1_765_600_000;

const WATCHING: StatusSnapshot = {
  now: NOW,
  connections: 1,
  pairs: [
    {
      pair: "USD/PHP",
      seen: NOW - 600,
      checked: NOW - 20,
      error: null,
      rate: 64.0825,
      stamp: NOW - 3600,
    },
  ],
};

describe("the status page", () => {
  it("shows the pair, its rate and that the cron just ran", () => {
    const body = statusPage(WATCHING);

    expect(body).toContain("USD/PHP");
    expect(body).toContain("64.0825");
    expect(body).toContain("1 watched pair");
    expect(body).toContain("1 app connected");
    expect(body).toContain("The cron is checking every minute");
    expect(body).toContain("20 s ago");
    expect(body).toContain('http-equiv="refresh"');
  });

  it("says the cron may be stopped when the last check is old", () => {
    const stale: StatusSnapshot = {
      ...WATCHING,
      pairs: [{ ...WATCHING.pairs[0]!, checked: NOW - 900 }],
    };
    const body = statusPage(stale);

    expect(body).toContain("The cron may be stopped");
    expect(body).toContain("no check for 15 min ago");
  });

  it("shows why a check failed, with the text escaped", () => {
    const broken: StatusSnapshot = {
      ...WATCHING,
      pairs: [{ ...WATCHING.pairs[0]!, error: "Wise said <no> & left" }],
    };
    const body = statusPage(broken);

    expect(body).toContain("Wise said &lt;no&gt; &amp; left");
    expect(body).not.toContain("<no>");
  });

  it("says so when no pair is watched", () => {
    const body = statusPage({ now: NOW, connections: 0, pairs: [] });

    expect(body).toContain("No pair is watched");
    expect(body).toContain("0 watched pairs");
    expect(body).toContain("0 apps connected");
  });

  it("marks a pair that was never checked, and one without a rate", () => {
    const body = statusPage({
      now: NOW,
      connections: 2,
      pairs: [
        { pair: "USD/EUR", seen: NOW, checked: 0, error: null, rate: null, stamp: null },
        { pair: "EUR/USD", seen: NOW, checked: NOW - 5, error: null, rate: 1.1, stamp: NOW },
      ],
    });

    expect(body).toContain("never checked");
    expect(body).toContain("2 watched pairs");
    expect(body).toContain("2 apps connected");
  });
});
