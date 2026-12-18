/**
 * FCM HTTP v1 data push for registered Android devices.
 *
 * The legacy FCM server-key API is retired; v1 mints a short-lived OAuth2
 * access token from a Google service account (RS256 JWT). The service-account
 * JSON is supplied through the `FCM_SERVICE_ACCOUNT` Worker secret and is never
 * stored in source.
 *
 * If the secret is absent or the account cannot be parsed, push is simply
 * unconfigured: callers skip it and the existing WebSocket / rate / cron paths
 * are completely unaffected.
 */

export type ServiceAccount = {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
};

export type PushResult = {
  /** Tokens FCM accepted for delivery; their last-seen time can be refreshed. */
  deliveredTokens: string[];
  /** Tokens FCM explicitly reported as unregistered/not found; safe to delete. */
  invalidTokens: string[];
  /** A transient failure (network/429/5xx); the caller may keep tokens and retry later. */
  retry: boolean;
  /** False when FCM_SERVICE_ACCOUNT is missing or unreadable. */
  configured: boolean;
};

const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const OAUTH_FALLBACK = "https://oauth2.googleapis.com/token";
const FCM_HOST = "https://fcm.googleapis.com/v1/projects";

/** FCM rejects these names in a data payload; "to" is avoided defensively too. */
const FCM_RESERVED_DATA_KEYS = new Set([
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
]);

/**
 * Turn one rate message into the string-only FCM data map, dropping reserved
 * keys. Invalid JSON throws so the caller can skip the send.
 */
export function toFcmData(rateMessageJson: string): Record<string, string> {
  const parsed = JSON.parse(rateMessageJson) as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (FCM_RESERVED_DATA_KEYS.has(key)) continue;
    out[key] = value === null || value === undefined ? "" : String(value);
  }
  return out;
}

let oauthCache: { iss: string; token: string; exp: number } | null = null;

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlJson(obj: unknown): string {
  return b64url(new TextEncoder().encode(JSON.stringify(obj)));
}

function pemToDer(pem: string): Uint8Array {
  const body = pem
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  const bin = atob(body);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

export function parseServiceAccount(json: string | undefined): ServiceAccount | null {
  if (!json) return null;
  try {
    const o = JSON.parse(json) as Partial<ServiceAccount>;
    if (
      o &&
      typeof o.project_id === "string" &&
      typeof o.client_email === "string" &&
      typeof o.private_key === "string"
    ) {
      return {
        project_id: o.project_id,
        client_email: o.client_email,
        private_key: o.private_key,
        token_uri: typeof o.token_uri === "string" ? o.token_uri : undefined,
      };
    }
  } catch {
    // Bad/empty secret: treat as unconfigured rather than throwing into cron.
  }
  return null;
}

async function importSigningKey(privateKeyPem: string): Promise<CryptoKey> {
  const der = pemToDer(privateKeyPem);
  return crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

async function oauthToken(sa: ServiceAccount, fetcher: typeof fetch): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  if (oauthCache && oauthCache.iss === sa.client_email && oauthCache.exp - 60 > nowSec) {
    return oauthCache.token;
  }

  const header = { alg: "RS256", typ: "JWT" };
  const claims = {
    iss: sa.client_email,
    scope: SCOPE,
    aud: sa.token_uri || OAUTH_FALLBACK,
    iat: nowSec,
    exp: nowSec + 3600,
  };
  const signingInput = `${b64urlJson(header)}.${b64urlJson(claims)}`;
  const key = await importSigningKey(sa.private_key);
  const signature = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(signingInput)),
  );
  const assertion = `${signingInput}.${b64url(signature)}`;

  const body = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion,
  });
  const res = await fetcher(sa.token_uri || OAUTH_FALLBACK, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  if (!res.ok) throw new Error(`oauth ${res.status}`);
  const data = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) throw new Error("oauth no token");

  const exp = nowSec + (data.expires_in ?? 3600);
  oauthCache = { iss: sa.client_email, token: data.access_token, exp };
  return data.access_token;
}

function isInvalidToken(status: number, body: string): boolean {
  if (status === 404) return true;
  if (status === 400 && /UNREGISTERED|NOT_FOUND/i.test(body)) return true;
  return false;
}

/**
 * Send one data-only message to each FCM token. Never throws for per-token
 * delivery problems; reports tokens to prune and whether a retry is sensible.
 */
export async function sendFcmToDevices(opts: {
  serviceAccountJson?: string;
  tokens: string[];
  data: Record<string, string>;
  fetcher?: typeof fetch;
  log?: (msg: string) => void;
}): Promise<PushResult> {
  const tokens = opts.tokens;
  const data = opts.data;
  const fetcher = opts.fetcher ?? fetch;
  const log = opts.log ?? (() => {});

  const sa = parseServiceAccount(opts.serviceAccountJson);
  if (!sa) return { deliveredTokens: [], invalidTokens: [], retry: false, configured: false };
  if (tokens.length === 0) {
    return { deliveredTokens: [], invalidTokens: [], retry: false, configured: true };
  }

  let accessToken: string;
  try {
    accessToken = await oauthToken(sa, fetcher);
  } catch (e) {
    log(`fcm oauth failed: ${e instanceof Error ? e.message : String(e)}`);
    return { deliveredTokens: [], invalidTokens: [], retry: true, configured: true };
  }

  const url = `${FCM_HOST}/${encodeURIComponent(sa.project_id)}/messages:send`;
  const deliveredTokens: string[] = [];
  const invalidTokens: string[] = [];
  let retry = false;

  for (const token of tokens) {
    const message = { message: { token, android: { priority: "HIGH" }, data } };
    let res: Response;
    let text = "";
    try {
      res = await fetcher(url, {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
        body: JSON.stringify(message),
      });
      text = await res.text();
    } catch (e) {
      log(`fcm network error: ${e instanceof Error ? e.message : String(e)}`);
      retry = true;
      continue;
    }

    if (res.ok) {
      deliveredTokens.push(token);
      continue;
    }

    if (isInvalidToken(res.status, text)) {
      invalidTokens.push(token);
      log("fcm reported an unregistered token; it will be pruned");
    } else if (res.status === 429 || res.status >= 500) {
      retry = true;
      log(`fcm retryable status ${res.status}`);
    } else {
      // 401/403 or another 4xx: do not delete a possibly-valid token and do not
      // spin a tight retry loop; just log the bounded response body.
      log(`fcm send failed status ${res.status}: ${text.slice(0, 200)}`);
    }
  }

  return { deliveredTokens, invalidTokens, retry, configured: true };
}
