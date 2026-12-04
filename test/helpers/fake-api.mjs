// The store's transport in tests (store-hooks.mjs swaps it in for src/api.ts): it records every
// hand-off, answers from `replies`, and lets a test deliver server events with `emit`.
export const handoffs = []
export const replies = []
let deliver = () => {}
export const emit = (e) => deliver(e)
export function connectEvents(cb) {
  deliver = cb
}
export const api = new Proxy(
  {},
  {
    get: (_, method) =>
      method === 'handoff'
        ? async (body) => {
            handoffs.push(body)
            return replies.shift() ?? { ok: true, sent: true }
          }
        : method === 'getState'
          ? () => new Promise(() => {}) // never settles: init() loads no board over the test's, and nothing saves
          : async () => [],
  },
)
