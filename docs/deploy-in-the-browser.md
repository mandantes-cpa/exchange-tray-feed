# Deploy in the browser, no terminal

Cloudflare can build and deploy this repository for you every time you push.
You need two things: a free Cloudflare account, and the GitHub account that owns
`exchange-tray-feed`.

## Before you start: make a key

The key sits in every rate address. Make it now and write it down, because you
need it twice: once in Cloudflare, once in Exchange Tray.

- **At least 16 characters.** Shorter keys are refused with `not found`, because
  the Worker will not accept a key that is easy to guess. The limit is 128.
- Letters and digits only. `-` and `_` also work. No spaces, no `!` `$` `?` `/`.
- The key is case sensitive: `Abc` and `abc` are different keys.
- Good shapes: four random words run together, or a password generator set to 24
  or more characters with letters and digits. Example:
  `leltrayfeed-usd-php-7f3kqm`.

The key in the address and the secret `FEED_KEY` must be the **same text**. One
extra space or one change of case gives `wrong key`.

## Step 1 — Create the Worker from the repository

1. Open [Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages).
2. Select **Create application**.
3. Choose **GitHub**. Not **Hello World**, and not **Pages**.
4. Cloudflare sends you to GitHub. Two separate things happen there:
   - **Authorize** the *Cloudflare Workers & Pages* app for your own GitHub user.
     This tells Cloudflare who you are. It is done once.
   - **Install** the same app and choose **Only select repositories**, then pick
     `exchange-tray-feed`. This decides which repositories Cloudflare can read.
     The repository is private, so this step is required.
5. You come back to Cloudflare. Pick the repository `exchange-tray-feed` and the
   branch `main`.

If `exchange-tray-feed` is not in the list, the app is installed on another
GitHub account. Select **Add GitHub account** and install it on the account that
owns the repository.

## Step 2 — Fill in the settings

| Field | What to put |
| --- | --- |
| Project name | `exchange-tray-feed` |
| Git branch | `main` |
| Build command | leave it empty |
| Deploy command | `npx wrangler deploy` (the default) |
| Root directory | `/` |

Select **Save and Deploy**. The first build takes about a minute.

The project name must be `exchange-tray-feed`, because that is the name in
`wrangler.jsonc`. Two different names make two Workers.

**What you want to see in the build log:** a line like `Deployed
exchange-tray-feed` and the address:

```
https://exchange-tray-feed.YOUR-SUBDOMAIN.workers.dev
```

Write that address down. It ends in `workers.dev`.

At this point the rate address answers `feed key is not set`. That is correct:
the key comes next.

## Step 3 — Add the key as a secret, click by click

A secret is a value that the Worker can read and nobody can read back. The
dashboard shows the name `FEED_KEY` and hides the value.

1. Go to [Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages)
   and select the Worker **exchange-tray-feed**. (Not the repository, not the
   build — the Worker.)
2. Open **Settings**. On a narrow window the tab may be called **Settings** >
   **Variables and Secrets** directly.
3. Find the box **Variables and Secrets** (older dashboards say
   **Environment Variables**, or **Variables**). Select **Add**, or
   **Add variable**.
4. In the form:
   - **Variable name** / **Key**: `FEED_KEY`. Exactly this, in capitals. A typo
     means the Worker never sees the key.
   - **Value**: your key from the top of this page. Paste it. Check for a space
     at the end: a pasted space breaks the match.
   - **Type**: choose **Secret**, not **Text** / **Plaintext**. A secret is
     encrypted and hidden in the dashboard; a plain value is visible to anyone
     who can open the settings.
5. Select **Save**, **Add variable**, or **Deploy** — the button at the bottom of
   the form.
6. Wait for the note that a new version was deployed. Under **Deployments** you
   should see a new entry at the top, marked as current. If the entry says
   *Not deployed*, open **Deployments**, pick it, and select **Deploy**.

**To change the key later:** go back to **Variables and Secrets**, open the
`FEED_KEY` row, select **Edit** (or the **⋯** menu), type the new value, save,
and wait for the new version. The old key stops working at once.

**What never to do:** do not put the key in `wrangler.jsonc`, in the README, or
in a commit. It belongs in Cloudflare only.

## Step 4 — Try it in the browser

| Open this | You should see |
| --- | --- |
| `https://exchange-tray-feed.YOUR-SUBDOMAIN.workers.dev/` | A page saying the feed is running. |
| `.../v1/YOUR_KEY/rate?from=USD&to=PHP` | `{"from":"USD","to":"PHP","rate":64.0812,"stamp":1797166922}` |
| `.../v1/YOUR_KEY/status` | A page with the watched pairs and the time of the last check. If that time is more than three minutes old, the cron may be stopped. |
| the same address with a wrong key | `wrong key` |
| `.../v1/short/rate?from=USD&to=PHP` | `not found` (the key is under 16 characters) |

Each answer tells you which step is wrong:

| Answer | Meaning |
| --- | --- |
| `feed key is not set` | There is no secret named `FEED_KEY` yet. Do Step 3. |
| `not found` | The key part of the address is wrong: under 16 characters, too long, or has a symbol in it. The Worker stops here and never reads the secret. |
| `wrong key` | The address is good, but the key in it is not the value of `FEED_KEY`. Compare them, letter by letter, and check case and spaces. |
| `from and to must be three-letter currency codes` | A code is missing or has a digit. |
| `404` with `rate: null` | Nothing is stored for the pair yet. One cron run fills it in. |

## Step 5 — Tell Exchange Tray

In `%APPDATA%\ExchangeTray\config.toml`:

```toml
feed_url = "https://exchange-tray-feed.YOUR-SUBDOMAIN.workers.dev/v1/YOUR_KEY/rate"
```

The app's menu does the same: **Rate feed address...**, then paste the address.

The app does not read that address as a page. It turns it into the live connection on
`/v1/YOUR_KEY/ws` and waits there. It does that on its own; there is nothing else to set.

## After the first deploy

- **A push to `main` deploys by itself.** No terminal needed for a change.
- **The free plan covers this easily.** 1,440 cron runs plus 1,440 Durable Object calls a
  day against a limit of 100,000. See the table in the [README](../README.md).
- **To change the key:** Step 3 again with a new value. The old address stops
  working at once, so update Exchange Tray too.
- **To stop the builds:** Worker > **Settings** > **Build** > **Manage** under
  Git Repository > disconnect.
- **To remove everything:** Worker > **Settings** > **Delete**.

## If something goes wrong

| You see | Do this |
| --- | --- |
| The repository is not in the list | **Add GitHub account**, then install the app on the account that owns it, with **Only select repositories** set to `exchange-tray-feed`. |
| The build fails with `wrangler: not found` | Set **Build command** to `npm ci` in **Settings** > **Build**, then retry the build. |
| `feed key is not set` | The secret is missing or the Worker was not redeployed. Do Step 3, then **Deployments** > **Deploy**. |
| `not found` on a rate address | Make the key 16 characters or more, letters and digits only, and use the same text in the address. |
| `wrong key` | The key in the address is not the one in `FEED_KEY`. Check case and a trailing space. |
| The page loads but the rate is empty | Open the build log and check that the deploy said `Deployed exchange-tray-feed`. |
