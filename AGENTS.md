# AGENTS.md

## Working in this repo

- **Every path starts at the repo root**, also when you only read or search: `sed -n 1,80p server/src/index.ts`. A bare `cd` carries over into your next call and breaks its paths, so put every `cd` in a subshell: `(cd server && npm run test:file -- test/cbz.test.ts)`.
- **Run test files with `test:file`**, in `server` and `web`. It ends a hung test after 30 seconds; under plain `node --test` or `tsx --test`, a test that fails by never finishing hangs the call.
- **A change in `web/src` is done when its browser tests pass.** They look for labels, roles and requests that unit tests and the typecheck don't cover, and they cause most failed CI runs. Find the specs with `rg -l "<label or route>" web/test/e2e`, update them, then build and run them: `npm run build:vite --workspace @h-tosho/web` and `(cd web && npx playwright test <name>.spec.ts)`.
- **Read long files in ranges.** Many source files and `docs/architecture.md` exceed what one call can show. Locate the part with `rg -n`, then print up to 800 lines per call.
- **Give `rg` a path**, as in `rg -n "text" server web docs`. Without one it can wait on standard input until the call times out.

## Agent skills

### Issue tracker

Issues are tracked in this repo's GitHub Issues (hiranaka99/H-Tosho), via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Uses the five default triage labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
