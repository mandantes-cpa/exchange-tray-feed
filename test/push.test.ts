import { describe, expect, it } from "vitest";
import { rateMessage } from "../src/monitor";
import { parseServiceAccount, sendFcmToDevices, toFcmData } from "../src/push";

type FetchCall = { url: string; init?: RequestInit };

async function serviceAccount(email: string): Promise<string> {
  const keys = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = new Uint8Array(
    (await crypto.subtle.exportKey("pkcs8", keys.privateKey)) as ArrayBuffer,
  );
  let bin = "";
  for (const byte of der) bin += String.fromCharCode(byte);
  const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(bin)}\n-----END PRIVATE KEY-----\n`;
  return JSON.stringify({
    project_id: "exchange-tray-test",
    client_email: email,
    private_key: pem,
    token_uri: "https://oauth2.example/token",
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("FCM data push", () => {
  it("reports missing or malformed service accounts as unconfigured", async () => {
    expect(parseServiceAccount(undefined)).toBeNull();
    expect(parseServiceAccount("{bad")).toBeNull();
    expect(parseServiceAccount(JSON.stringify({ project_id: "x" }))).toBeNull();

    let fetched = 0;
    const fetcher = (async () => {
      fetched += 1;
      return new Response();
    }) as unknown as typeof fetch;
    for (const json of [undefined, "{bad", JSON.stringify({ project_id: "x" })]) {
      const result = await sendFcmToDevices({
        serviceAccountJson: json,
        tokens: ["tok-good"],
        data: { t: "rate" },
        fetcher,
      });
      expect(result).toEqual({
        deliveredTokens: [],
        invalidTokens: [],
        retry: false,
        configured: false,
      });
    }
    expect(fetched).toBe(0);
  });

  it("sends data-only messages and classifies token and retry outcomes", async () => {
    const calls: FetchCall[] = [];
    const statuses: Record<string, [number, unknown]> = {
      "tok-good": [200, { name: "projects/exchange-tray-test/messages/1" }],
      "tok-gone": [404, { error: { status: "NOT_FOUND" } }],
      "tok-bad": [400, { error: { details: [{ errorCode: "UNREGISTERED" }] } }],
      "tok-slow": [429, { error: { status: "RESOURCE_EXHAUSTED" } }],
      "tok-broken": [503, { error: { status: "UNAVAILABLE" } }],
      "tok-denied": [403, { error: { status: "PERMISSION_DENIED" } }],
    };
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, init });
      if (url === "https://oauth2.example/token") {
        const form = new URLSearchParams(String(init?.body));
        expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
        const parts = (form.get("assertion") ?? "").split(".");
        expect(parts).toHaveLength(3);
        const claims = JSON.parse(
          atob((parts[1] ?? "").replace(/-/g, "+").replace(/_/g, "/")),
        ) as { scope: string; iss: string };
        expect(claims.iss).toBe("push-main@test.example");
        expect(claims.scope).toBe("https://www.googleapis.com/auth/firebase.messaging");
        return jsonResponse({ access_token: "access-123", expires_in: 3600 });
      }
      const payload = JSON.parse(String(init?.body)) as {
        message: { token: string };
      };
      const [status, body] = statuses[payload.message.token] ?? [500, {}];
      return jsonResponse(body, status);
    }) as unknown as typeof fetch;

    const data = {
      t: "rate",
      from: "USD",
      to: "PHP",
      rate: "64.12",
      stamp: "1765600000",
    };
    const result = await sendFcmToDevices({
      serviceAccountJson: await serviceAccount("push-main@test.example"),
      tokens: Object.keys(statuses),
      data,
      fetcher,
    });

    expect(result).toEqual({
      deliveredTokens: ["tok-good"],
      invalidTokens: ["tok-gone", "tok-bad"],
      retry: true,
      configured: true,
    });

    const oauthCalls = calls.filter((call) => call.url === "https://oauth2.example/token");
    const fcmCalls = calls.filter((call) => call.url.startsWith("https://fcm.googleapis.com/"));
    expect(oauthCalls).toHaveLength(1);
    expect(fcmCalls).toHaveLength(6);

    const first = fcmCalls[0]!;
    expect(first.url).toBe("https://fcm.googleapis.com/v1/projects/exchange-tray-test/messages:send");
    expect((first.init?.headers as Record<string, string>).authorization).toBe("Bearer access-123");
    const sent = JSON.parse(String(first.init?.body)) as {
      message: { token: string; android: { priority: string }; data: Record<string, string>; notification?: unknown };
    };
    expect(sent).toEqual({
      message: {
        token: "tok-good",
        android: { priority: "HIGH" },
        data,
      },
    });
    expect(sent.message.notification).toBeUndefined();
  });

  it("keeps tokens and reports retry when OAuth fails", async () => {
    const fetcher = (async (input: string | URL | Request) => {
      expect(String(input)).toBe("https://oauth2.example/token");
      return new Response("down", { status: 500 });
    }) as unknown as typeof fetch;

    const result = await sendFcmToDevices({
      serviceAccountJson: await serviceAccount("push-oauth@test.example"),
      tokens: ["tok-good"],
      data: { t: "rate" },
      fetcher,
    });
    expect(result).toEqual({
      deliveredTokens: [],
      invalidTokens: [],
      retry: true,
      configured: true,
    });
  });
});

const RESERVED_DATA_KEYS = [
  "from",
  "to",
  "notification",
  "message_type",
  "message_id",
  "registration_id",
  "collapse_key",
  "priority",
  "content_available",
  "delay_while_idle",
  "time_to_live",
  "restricted_package_name",
  "data",
];

const QUOTE = { from: "USD", to: "PHP", rate: 64.12, stamp: 1765600000 };

describe("FCM data mapping", () => {
  it("drops reserved keys but keeps the rate fields as strings", () => {
    const wire = rateMessage(QUOTE, 64.09);
    const parsed = JSON.parse(wire) as Record<string, unknown>;
    expect(parsed.from).toBe("USD");
    expect(parsed.to).toBe("PHP");

    const data = toFcmData(wire);
    expect(data).toEqual({
      t: "rate",
      rate: "64.12",
      stamp: "1765600000",
      prev: "64.09",
    });
    expect(Object.values(data).every((value) => typeof value === "string")).toBe(true);
    for (const key of RESERVED_DATA_KEYS) expect(data).not.toHaveProperty(key);
  });

  it("omits prev when the message has no previous rate", () => {
    const data = toFcmData(rateMessage(QUOTE, null));
    expect(data).toEqual({ t: "rate", rate: "64.12", stamp: "1765600000" });
    expect(data).not.toHaveProperty("prev");
    expect(Object.values(data).every((value) => typeof value === "string")).toBe(true);
  });

  it("strips every reserved key and keeps other fields as strings", () => {
    const input: Record<string, unknown> = {
      t: "rate",
      rate: 64.12,
      stamp: 1765600000,
      extra: 7,
      empty: null,
    };
    for (const key of RESERVED_DATA_KEYS) input[key] = "reserved-value";

    const data = toFcmData(JSON.stringify(input));
    expect(data).toEqual({
      t: "rate",
      rate: "64.12",
      stamp: "1765600000",
      extra: "7",
      empty: "",
    });
    for (const key of RESERVED_DATA_KEYS) expect(data).not.toHaveProperty(key);
    expect(Object.values(data).every((value) => typeof value === "string")).toBe(true);
  });

  it("throws on invalid JSON so the caller can skip the send", () => {
    expect(() => toFcmData("{bad")).toThrow();
  });
});
