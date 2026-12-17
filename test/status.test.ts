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
    expect(body).toContain("The cron is checking every minute");
    expect(body).toContain("Last check 20 s ago · 1 app connected");
    expect(body).toContain("As of");
    expect(body).toContain('http-equiv="refresh"');
  });

  it("names the pairs that are behind while the cron still runs", () => {
    const body = statusPage({
      now: NOW,
      connections: 2,
      pairs: [
        WATCHING.pairs[0]!,
        { ...WATCHING.pairs[0]!, pair: "EUR/USD", checked: NOW - 900 },
        { ...WATCHING.pairs[0]!, pair: "USD/JPY", checked: NOW - 240 },
      ],
    });

    expect(body).toContain("2 pairs behind");
    expect(body).toContain("Their last check was 15 min ago · the newest was 20 s ago");
  });

  it("says the cron may be stopped when the last check is old", () => {
    const stale: StatusSnapshot = {
      ...WATCHING,
      pairs: [{ ...WATCHING.pairs[0]!, checked: NOW - 900 }],
    };
    const body = statusPage(stale);

    expect(body).toContain("The cron may be stopped");
    expect(body).toContain("Its last check was 15 min ago");
    expect(body).toContain("class=\"verdict late\"");
  });

  it("does not call the cron stopped when no app is connected", () => {
    const body = statusPage({
      now: NOW,
      connections: 0,
      pairs: [{ ...WATCHING.pairs[0]!, checked: NOW - 7200 }],
    });

    expect(body).toContain("No app is connected");
    expect(body).toContain("The cron asks Wise nothing until an app connects");
    expect(body).not.toContain("The cron may be stopped");
    expect(body).not.toContain("pair-check late");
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

    expect(body).toContain("Nothing to check yet");
    expect(body).toContain("No pair is watched");
    expect(body).not.toContain("<table");
    expect(body).not.toContain('class="verdict');
  });

  it("waits for the first check when none has been written down", () => {
    const body = statusPage({
      now: NOW,
      connections: 2,
      pairs: [
        { pair: "USD/EUR", seen: NOW, checked: 0, error: null, rate: null, stamp: null },
        { pair: "EUR/USD", seen: NOW, checked: 0, error: null, rate: null, stamp: null },
      ],
    });

    expect(body).toContain("Waiting for the first check");
    expect(body).toContain("The next cron run adds one");
    expect(body).toContain("2 apps connected");
    expect(body).toContain("not yet");
    expect(body).toContain("none yet");
  });

  it("says the cron is fine when one pair is fresh and another has none yet", () => {
    const body = statusPage({
      now: NOW,
      connections: 2,
      pairs: [
        { pair: "USD/EUR", seen: NOW, checked: 0, error: null, rate: null, stamp: null },
        { pair: "EUR/USD", seen: NOW, checked: NOW - 5, error: null, rate: 1.1, stamp: NOW },
      ],
    });

    expect(body).toContain("The cron is checking every minute");
    expect(body).toContain("not yet");
    expect(body).toContain("none yet");
  });

  it("groups thousands and keeps six decimals at most", () => {
    const body = statusPage({
      ...WATCHING,
      pairs: [{ ...WATCHING.pairs[0]!, rate: 1234.5678 }, { ...WATCHING.pairs[0]!, pair: "USD/JPY", rate: 150.1 }],
    });

    expect(body).toContain("1,234.5678");
    expect(body).toContain("150.1");
  });

  it("counts a registered device as a watcher when no socket is connected", () => {
    const body = statusPage({
      now: NOW,
      connections: 0,
      devices: 2,
      pairs: [{ ...WATCHING.pairs[0]!, checked: NOW - 20 }],
    });

    expect(body).toContain("The cron is checking every minute");
    expect(body).toContain("Last check 20 s ago · 2 devices registered");
    expect(body).not.toContain("No app is connected");
  });

  it("still reports a stopped cron for device-only watchers", () => {
    const body = statusPage({
      now: NOW,
      connections: 0,
      devices: 1,
      pairs: [{ ...WATCHING.pairs[0]!, checked: NOW - 900 }],
    });

    expect(body).toContain("The cron may be stopped");
    expect(body).toContain("1 device registered");
    expect(body).not.toContain("No app is connected");
  });

  it("names both sockets and devices when both are present", () => {
    const body = statusPage({ ...WATCHING, devices: 1 });

    expect(body).toContain("1 app connected · 1 device registered");
    expect(body).toContain("The cron is checking every minute");
  });
});
