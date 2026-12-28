# Exchange Tray rate feed

**Cloudflare watches the rate. Exchange Tray waits.**

This Worker is the backend of [Exchange Tray](https://github.com/mandantes-cpa/exchange-tray), the
Windows 11 taskbar readout. It reads the Wise mid-market rate once a minute, and it tells the app
when — and only when — the rate changes. The app never asks Wise itself.

## How it works

```
cron (* * * * *)  ──▶  Worker  ──▶  Durable Object  ──▶  wise.com
                                        │
                                        ├─ SQLite: rates, watched pairs and push devices
                                        ├─ hibernating WebSockets ──▶  Exchange Tray
                                        └─ optional FCM data push ──▶  Exchange Tray for Android
```

1. **A cron trigger runs every minute.** With no app connected and no registered push device there
   is no pair to check, so the run costs one request and stops at once.
2. **The Worker asks Wise** for each pair an app or registered device has asked for. It tries
   `api.wise.com/v1/rates/live` first, then `wise.com/rates/live`, then
   `wise.com/rates/history+live`. It validates the answer: the pair must be the one requested,
   the rate must be a positive number, and the sample must not be older than the one already
   stored. A `429` answer from Wise starts a pause (`Retry-After` when Wise sends it, else five
   minutes, at most fifteen) during which the Worker does not ask Wise again.
3. **It compares the rate with the stored one.** A rate that did not move is not written and not
   sent. Every run still ends with one small `checked` message, so an app can tell a quiet market
   from a stopped cron.
4. **A changed rate is written to SQLite** and broadcast to the apps watching that pair, through a
   Durable Object with hibernatable WebSockets. Registered Android devices also get an optional
   data-only FCM push. The Durable Object sleeps while nothing happens; a client's keep-alive is
   answered by Cloudflare's runtime and does not wake it.

Both halves speak one small protocol over `wss://`:

| Direction | Message |
| --- | --- |
| app connects | `{"t":"hello","from":"USD","to":"PHP","rate":64.0812,"stamp":1797166922,"codes":[…]}` |
| rate changed | `{"t":"rate","from":"USD","to":"PHP","rate":64.0933,"stamp":1797166982,"prev":64.0812}` |
| app asks for the currency list | `{"t":"codes"}` → `{"t":"codes","list":[…]}` |
| a check ran | `{"t":"checked","at":1797167042}` (adds `"error":"Wise answered HTTP 429"` when the last check failed) |
| a problem | `{"t":"error","message":"Wise could not be reached"}` |

`stamp` is Unix seconds; `prev` is the rate before this one, which is what the app's arrow points
from.

`checked` is sent after every cron run, whatever the rate did, with each pair's last check error
when there is one. The `hello` message carries the same `error` when the last check failed. It costs
nothing extra: the object is already awake for the run, and the message is a few bytes. An app that
hears no check for three minutes marks its number stale.

### Android push (optional)

The Android app can register an FCM token to receive the same rate-change message as a data-only
push. The WebSocket protocol above is unchanged. Push is off unless the Worker secret
`FCM_SERVICE_ACCOUNT` holds a Google service-account JSON for Firebase Cloud Messaging.

Register a device:

```http
POST https://exchange-tray-feed.YOUR-SUBDOMAIN.workers.dev/v1/YOUR_KEY/register
Content-Type: application/json

{"token":"<fcm-registration-token>","from":"USD","to":"PHP","platform":"android"}
```

| Response | Meaning |
| --- | --- |
| `200 {"ok":true}` | Registered, or accepted without storing when push is not configured. |
| `401 wrong key` | The key does not match `FEED_KEY`. |
| `400` | Invalid JSON, token or currency codes, or `from` equals `to`. |
| `405` | The method is not `POST`. |

A registered pair is checked by cron even when no WebSocket is open. The FCM `data` payload carries
`t=rate`, `rate`, `stamp`, and optional `prev`, with every value as a string. It omits the reserved
FCM keys `from` and `to`; the Android app uses its cached pair. There is no notification block.
Invalid tokens are removed when FCM reports them unregistered. Devices are dropped after 30 days
without registration or a successful push.

## Deploy it

You need a free Cloudflare account. Two ways; the terminal one is shorter.

### In the terminal

```sh
npm ci
npx wrangler login                  # once
npx wrangler secret put FEED_KEY    # paste a key: 16–128 letters, digits, - or _
FEED_KEY=YOUR_KEY npm run deploy
```

To enable Android push, add one optional secret before deploying:

```sh
npx wrangler secret put FCM_SERVICE_ACCOUNT   # paste the full Firebase service-account JSON
```

If `FCM_SERVICE_ACCOUNT` is missing or unusable, `/register` returns `{"ok":true}` without storing
a device and the existing WebSocket, rate and cron behavior is unchanged. Never commit the
service-account JSON.

In PowerShell, set the key first: `$env:FEED_KEY = "YOUR_KEY"; npm run deploy`.

`npm run deploy` uploads the Worker, then connects the way the app does and waits up to 150 s for
one `checked` message. If no check comes, the command fails and says what to try. A cron that
stopped after a trigger change is then caught at once, not fifteen minutes later. Without
`FEED_KEY` the upload still happens, and the check says it was skipped.

The last command prints the address:

```
https://exchange-tray-feed.YOUR-SUBDOMAIN.workers.dev
```

Your rate address is that address plus `/v1/YOUR_KEY/rate`:

```
https://exchange-tray-feed.YOUR-SUBDOMAIN.workers.dev/v1/YOUR_KEY/rate
```

### The status page

Put `/status` in place of `/rate` to see the watched pairs and the time of the last check:

```
https://exchange-tray-feed.YOUR-SUBDOMAIN.workers.dev/v1/YOUR_KEY/status
```

Open it when you want to know that the once-a-minute check still runs. It needs the key, like the
rest of the address. If the last check is more than three minutes old, the page says the cron may be
stopped. It reloads itself every 30 seconds while it is open.

### In the browser

Cloudflare can build and deploy this repository for you. The key, the clicks and the secrets are
described step by step in [docs/deploy-in-the-browser.md](docs/deploy-in-the-browser.md).

### The key

- At least 16 characters, at most 128. Letters, digits, `-` and `_` only.
- The key in the address and the secret `FEED_KEY` must be the same text, in the same case.
- It is a shared secret, not a user account: anybody with the address can read the rate and wake the
  Worker. Treat it like a password in a URL.

> If a Worker built from this repository asks for `FEED_KEY` as a secret, the key lives in Cloudflare
> only. Never put it in `wrangler.jsonc`, in the README or in a commit.

## Try it

| Open | You should see |
| --- | --- |
| `https://…workers.dev/` | A short page saying the feed is running. |
| `…/v1/YOUR_KEY/rate?from=USD&to=PHP` | `{"from":"USD","to":"PHP","rate":64.0812,"stamp":1797166922}` |
| that address with a wrong key | `wrong key` (401) |
| `…/v1/short/rate?from=USD&to=PHP` | `not found` (404): the key is under 16 characters |
| `…/v1/YOUR_KEY/rate?from=USD&to=USD` | `from and to are the same currency` (400) |
| `…/v1/YOUR_KEY/status` | A page with the watched pairs and the time of the last check. |

A `404` with `rate: null` before the first check is normal: nothing is stored for the pair yet. One
cron run, or one app connection, fills it in.

## Add it to Exchange Tray

In the app, choose **Rate feed address...** and paste:

```
https://exchange-tray-feed.YOUR-SUBDOMAIN.workers.dev/v1/YOUR_KEY/rate
```

The app turns that into the live connection on its own. The same address can go in
`%APPDATA%\ExchangeTray\config.toml` as `feed_url`.

## Cost

The free plan covers this, with room to spare. The numbers for one app watching one pair:

| Resource | Free plan | This feed |
| --- | --- | --- |
| Worker requests | 100,000/day | 1,440 cron runs + 1,440 Durable Object calls = 2,880/day |
| CPU time | 10 ms/request | a few milliseconds: one JSON read and one comparison |
| Durable Objects | SQLite only | one object, four small tables |
| Durable Object storage | 5 GB | a few kilobytes |
| Cron triggers | one a minute | one a minute |
| WebSocket message | — | answered by the runtime unless it is for the object |

Wise calls: one a minute per watched pair, at most. That is the same public endpoint and the same
rate the app used to ask itself; nothing here is a faster cadence than before. A pair nobody has
watched for a week is dropped from storage, and its Wise calls stop.

## What it keeps

| Table | Holds |
| --- | --- |
| `quote` | the last accepted rate of each pair, with its stamp |
| `watched` | each pair an app has asked for, with when it was last seen |
| `meta` | Wise's currency list and when it was read (a week) |
| `device` | registered FCM token, its pair, platform, when it was last seen and created |

Nothing else is stored. There is no logging of addresses, keys or rates beyond the Worker's own
observability.

## Limits

- One rate per pair, no history.
- A check every minute; a rate that moves twice within a minute is seen once.
- A move smaller than the sixth significant digit is not a new number for the readout, so it is not
  sent.
- Wise's public feed is undocumented and may change. If it stops, the app keeps the last number and
  marks it as out of date.

## Development

```sh
npm ci
npm run typecheck
npm test          # 55 unit tests: monitor, status, devices, /register and FCM push
npm run dev       # local Worker on http://127.0.0.1:8787
```

The unit tests cover the rule the whole design rests on: a rate is written and announced only when it
changed, a refusal from Wise changes nothing, and an older sample never moves the number backwards.
They also cover the device store and watcher union, `/register` validation, and FCM OAuth,
delivery classification, and payload key filtering.

For a local end-to-end run, put a key in `.dev.vars` (`FEED_KEY=…`) and start the Worker with
`npx wrangler dev --test-scheduled`. Point Exchange Tray at
`http://127.0.0.1:8787/v1/YOUR_KEY/rate`; the app accepts a plain `http://` address only for this
machine. `curl "http://127.0.0.1:8787/__scheduled?cron=*+*+*+*+*"` runs one cron pass by hand.

## Removal

`npx wrangler delete` removes the Worker, and with it the Durable Object and its storage. Then remove
the address from Exchange Tray.

## License

MIT — see [LICENSE](LICENSE). The rates are Wise's, under Wise's own terms. This project is not
affiliated with Wise.
