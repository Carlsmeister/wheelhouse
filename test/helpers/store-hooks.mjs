// Lets plain `node --test` load src/store.ts: extensionless sibling imports resolve to their .ts file,
// and ./api resolves to the test's fake, so no browser or server is needed.
import { registerHooks } from 'node:module'
const FAKE_API = new URL('./fake-api.mjs', import.meta.url).href
registerHooks({
  resolve(specifier, context, next) {
    if (!context.parentURL?.includes('/src/') || !specifier.startsWith('.') || /\.[cm]?[jt]sx?$/.test(specifier)) return next(specifier, context)
    if (specifier === './api') return { url: FAKE_API, shortCircuit: true }
    return next(`${specifier}.ts`, context)
  },
})
// What store.ts touches at import and in announce(): no browser in Node.
globalThis.document = { hasFocus: () => true, visibilityState: 'visible', title: '', body: { classList: { add() {}, remove() {} } } }
globalThis.addEventListener = () => {}
