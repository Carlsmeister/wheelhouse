# Wheelhouse

Guidance for coding agents working in this repository. People start at the [README](README.md).

## Testing

Every command is copied from `package.json` and the README's "Build from Source". Node 24.
Install first with `npm ci`.
Install the browser-test prerequisite with `npx playwright install chromium` before running tests.
Browser tests fail explicitly when Chromium is missing.

| Command | Runs | Threshold |
|---|---|---|
| Full suite | `npm run build && npm test` | A check |
| Smoke | `npm run build` (type-check with `tsc -b`, then the Vite build) | A check |
| One test | `node --test {test}` | A check |
| Coverage on changed lines | Absent: no coverage tool is set up | None declared |
| Coupling change | Absent: none declared | None declared |
| Architecture rules | Absent: none declared; `tsc` rejects unused locals | None declared |

- **Build before the tests.** The static-serving and path-traversal test skips itself while
  `dist/index.html` is missing (`'serves the built app and refuses path traversal'` in
  `test/server.test.mjs`). `test/state-save-page.test.mjs`, `test/newer-board.test.mjs` and
  `test/snap-grid-page.test.mjs` load the built page and fail while `dist/index.html` is missing
  or older than `src/store.ts`, `src/api.ts`, `src/App.tsx`, `src/boardfile.ts` or
  `src/components/BoardScreen.tsx`: rebuild after editing them.
  `test/folder-browser.test.mjs` loads it too, and fails while `dist/index.html` is missing or
  older than `src/store.ts`, `src/api.ts`, `src/App.tsx`, `src/components/Home.tsx` or
  `src/components/ContextPanel.tsx`.
- **Install and build with `NODE_ENV` unset.** Under `NODE_ENV=production`, `npm ci` leaves
  out the dev dependencies, among them `typescript` and `vite`, which `npm run build` needs.
  The tests delete `NODE_ENV` from every server they start; with it set,
  `test/server.test.mjs` passes 23 of 23.
- **A test is named by its file**, `{test}` = `test/url.test.mjs`: Node's own test runner,
  the one `npm test` calls.
- **Each run owns its backend.** `test/server.test.mjs` starts the server on a free
  loopback port chosen at startup, with a throwaway HOME, `WHEELHOUSE_DATA` and `ZDOTDIR`
  (`test/helpers/server-fixture.mjs`), so two runs share neither a port nor a board.
  The port is reserved, released and then handed to the server, so another program can
  take it in between: the fixture retries only when the server reports its port in use,
  at most three attempts inside a 30 s startup budget. A failed startup prints the owned
  server's PID, endpoint, HOME and output. Shell and menu readiness waits allow 15 s.
  These are allowances, not a promise of speed on a loaded machine.
- **Workspace UI regressions run explicitly.** The normal suite's `test/*.test.mjs`
  glob excludes `test/ui`. Use `node --test test/ui/workspace-tabs.test.mjs` and
  `node --test test/ui/workspace-close-store.test.mjs`, sequentially after building.
  These require an installed `playwright-cli` (verified with 0.1.24) and its browser.
  Set `PLAYWRIGHT_CLI_JS` to that CLI's JavaScript entry and optionally
  `PLAYWRIGHT_NODE` to the Node 24 executable; the default is the runner's executable.
  Run both the test and CLI with Node 24, with `NODE_ENV` and `PORT` unset. The driver
  reports both runtimes, opens a fresh named session and closes only its own browser
  and loopback fixture. The fixture uses synthetic state and mocked transport; it
  never starts the application backend or reads a saved board. Missing prerequisites
  and browser failures fail the tests.
