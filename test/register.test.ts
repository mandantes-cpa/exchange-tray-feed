import { describe, expect, it } from "vitest";
import { handle } from "../src/handler";
import type { Env } from "../src/rates";

const KEY = "abcdefghijklmnop1234";
const SERVICE_ACCOUNT = JSON.stringify({
  project_id: "exchange-tray-test",
  client_email: "push@exchange-tray-test.iam.gserviceaccount.com",
  private_key: "test-key",
  token_uri: "https://oauth2.googleapis.com/token",
});

type RegisterCall = [token: string, from: string, to: string, platform: string];

function fakeEnv(serviceAccount?: string): { env: Env; calls: RegisterCall[] } {
  const calls: RegisterCall[] = [];
  const stub = {
    registerDevice: async (token: string, from: string, to: string, platform: string) => {
      calls.push([token, from, to, platform]);
      return { ok: true as const };
    },
  };
  const env = {
    FEED_KEY: KEY,
    FCM_SERVICE_ACCOUNT: serviceAccount,
    RATES: { getByName: (_name: string) => stub },
  } as unknown as Env;
  return { env, calls };
}

function registerRequest(body: string | undefined, key = KEY, method = "POST"): Request {
  return new Request(`https://feed.test/v1/${key}/register`, {
    method,
    headers: { "content-type": "application/json" },
    body: method === "GET" || method === "HEAD" ? undefined : body,
  });
}

describe("POST /v1/<key>/register", () => {
  it("rejects malformed JSON and non-object bodies with 400", async () => {
    for (const body of ["{", "null", "[]", '"token"', "42"]) {
      const { env, calls } = fakeEnv(SERVICE_ACCOUNT);
      const response = await handle(registerRequest(body), env);
      expect(response.status).toBe(400);
      expect(calls).toHaveLength(0);
    }
  });

  it("rejects invalid tokens, currency codes and equal pairs", async () => {
    for (const payload of [
      { token: "short", from: "USD", to: "PHP" },
      { token: "tokentest123", from: "US", to: "PHP" },
      { token: "tokentest123", from: "USD", to: "USD" },
    ]) {
      const { env, calls } = fakeEnv(SERVICE_ACCOUNT);
      const response = await handle(registerRequest(JSON.stringify(payload)), env);
      expect(response.status).toBe(400);
      expect(calls).toHaveLength(0);
    }
  });

  it("keeps method and key checks unchanged", async () => {
    const { env, calls } = fakeEnv(SERVICE_ACCOUNT);
    const get = await handle(registerRequest(undefined, KEY, "GET"), env);
    expect(get.status).toBe(405);
    const wrongKey = await handle(
      registerRequest(JSON.stringify({ token: "tokentest123", from: "USD", to: "PHP" }), "wrongkey1234567890"),
      env,
    );
    expect(wrongKey.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("normalises a valid registration and forwards it to the Durable Object", async () => {
    const { env, calls } = fakeEnv(SERVICE_ACCOUNT);
    const response = await handle(
      registerRequest(JSON.stringify({ token: "  tokentest123  ", from: "usd", to: "php" })),
      env,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(calls).toEqual([["tokentest123", "USD", "PHP", "android"]]);
  });

  it("does nothing when FCM is unconfigured or the secret is malformed", async () => {
    for (const secret of [
      undefined,
      "{not-json",
      JSON.stringify({ project_id: "exchange-tray-test" }),
    ]) {
      const { env, calls } = fakeEnv(secret);
      const response = await handle(
        registerRequest(JSON.stringify({ token: "tokentest123", from: "USD", to: "PHP" })),
        env,
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      expect(calls).toHaveLength(0);
    }
  });
});
