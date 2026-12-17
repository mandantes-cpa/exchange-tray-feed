import { handle, sameSecret } from "./handler";
import type { Env } from "./rates";
import { Rates } from "./rates";

export { Rates };
export type { Env };
export { handle, sameSecret };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handle(request, env);
  },

  /**
   * The monitor, once a minute.
   *
   * The rate work happens in the Durable Object, which holds the stored rates
   * and the open connections. With no app connected it has no pair to check and
   * the run ends at once.
   */
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    if (!env.FEED_KEY) return;
    await env.RATES.getByName("rates").sync();
  },
};
