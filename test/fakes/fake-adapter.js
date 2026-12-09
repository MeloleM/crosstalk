// In-memory fake adapter for testing core delivery, receipts, and retries
// without spawning or talking to any real harness.

/**
 * Create a test adapter implementing the crosstalk adapter interface.
 *
 * Inspect `adapter.delivered` (per-message records) or `adapter.calls`
 * (per-deliver invocation records). Call `adapter.failNext(n, message)` to
 * simulate transient delivery failures.
 */
export function makeFakeAdapter({
  id = 'fake',
  label = `Fake (${id})`,
  short = id,
  wake = 'any-process',
  quiet = 'turn-boundary',
} = {}) {
  let failuresLeft = 0;
  let failureMessage = 'fake delivery failure';

  const adapter = {
    id,
    label,
    short,
    exe: new RegExp(`^${short}(\\.exe)?$`, 'i'),
    capabilities: { wake, quiet },
    quietHow: `quiet: queued for next turn (${id})`,

    // Recorded deliveries for assertions.
    delivered: [],
    calls: [],

    /** Make the next `n` calls to deliver() throw an Error. */
    failNext(n = 1, message = 'fake delivery failure') {
      failuresLeft = n;
      failureMessage = message;
    },

    /** Clear recorded calls and pending failures. */
    reset() {
      adapter.delivered.length = 0;
      adapter.calls.length = 0;
      failuresLeft = 0;
    },

    reachability(agent, ctx) {
      if (wake === 'any-process') return { push: true, how: `instant (${id} adapter)` };
      if (wake === 'resident') {
        const live = agent?.receiver?.pid ? ctx.isAlive(agent.receiver.pid) : false;
        return live
          ? { push: true, how: `instant (${id} resident)` }
          : { push: false, how: `queued (${id} receiver not running)` };
      }
      return { push: false, how: `inbox only (${id})` };
    },

    async deliver(agent, msgs, ctx) {
      const list = Array.isArray(msgs) ? msgs : [msgs];
      const rendered = list.map((m) => ctx.render(m));
      adapter.calls.push({ agent, msgs: list, rendered, creds: ctx?.creds ?? null, at: Date.now() });

      if (failuresLeft > 0) {
        failuresLeft--;
        throw new Error(failureMessage);
      }

      for (let i = 0; i < list.length; i++) {
        adapter.delivered.push({
          agentId: agent.id,
          agentName: agent.name,
          msg: list[i],
          rendered: rendered[i],
          creds: ctx?.creds ?? null,
          at: Date.now(),
        });
      }
      return { via: `${id}-adapter` };
    },

    present() {
      return false;
    },
    install() {},
    uninstall() {},
  };

  return adapter;
}
