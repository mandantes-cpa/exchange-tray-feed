// Does the cron actually fire? `npm run deploy` runs this after the upload.
//
// It connects the way the app does and waits for the feed's `checked` message,
// which is sent after every cron run. No check within the limit means the deploy
// is live but nothing is watching the rate.

const base = (process.env.FEED_URL ?? "https://exchange-tray-feed.lelxd-online.workers.dev").replace(
  /\/+$/,
  "",
);
const key = process.env.FEED_KEY ?? "";
const pair = (process.env.PAIR ?? "USD/PHP").toUpperCase();
const limit = Number(process.env.VERIFY_SECONDS ?? "150");
const [from, to = ""] = pair.split("/");

if (!key) {
  console.error("verify-cron: set FEED_KEY to the feed's key, for example:");
  console.error("  FEED_KEY=your-key npm run deploy");
  process.exit(2);
}
if (!/^[A-Z]{3}$/.test(from) || !/^[A-Z]{3}$/.test(to)) {
  console.error(`verify-cron: PAIR must look like USD/PHP, not ${pair}`);
  process.exit(2);
}
if (typeof WebSocket !== "function") {
  console.error("verify-cron: this Node has no WebSocket; use Node 22 or newer");
  process.exit(2);
}

const socketUrl = `${base.replace(/^https/, "wss").replace(/^http/, "ws")}/v1/${key}/ws?from=${from}&to=${to}`;
console.log(`verify-cron: waiting up to ${limit} s for a check from ${base}`);

let done = false;
const timer = setTimeout(() => {
  console.error(`verify-cron: no check within ${limit} s, so the cron is not firing.`);
  console.error("verify-cron: the feed is unchecked. Run `npx wrangler triggers deploy`, then this again.");
  finish(1);
}, limit * 1000);

const socket = new WebSocket(socketUrl);

function finish(code) {
  if (done) return;
  done = true;
  clearTimeout(timer);
  try {
    socket.close(1000, "done");
  } catch {
    // Already closed.
  }
  setTimeout(() => process.exit(code), 300);
}

socket.addEventListener("message", (event) => {
  let message;
  try {
    message = JSON.parse(String(event.data));
  } catch {
    return;
  }
  // The hello also mentions a check, so only `t: "checked"` is proof of a run.
  if (message?.t !== "checked") return;
  const at = Number(message.at) || 0;
  const when = at > 0 ? new Date(at * 1000).toISOString().slice(11, 19) : "just now";
  console.log(`verify-cron: the cron fired at ${when} UTC`);
  finish(0);
});
socket.addEventListener("error", () => {
  if (done) return;
  console.error(`verify-cron: could not connect to ${base}`);
  finish(1);
});
socket.addEventListener("close", (event) => {
  if (done) return;
  console.error(`verify-cron: the feed closed the connection (${event.code}) before a check`);
  finish(1);
});
