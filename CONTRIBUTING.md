# Contributing to H-Tosho

Thanks for helping improve H-Tosho. Bug reports, fixes, and focused improvements
are welcome.

## Before you start

- **Bugs:** search the [existing issues](https://github.com/hiranaka99/H-Tosho/issues)
  first, then use the bug report form.
- **Larger changes:** open an issue describing the problem before writing code,
  so we can agree on the approach before you invest time in it.
- **Security problems:** do not open an issue. Follow [SECURITY.md](SECURITY.md).

## Keep it safe to share

Some supported sources contain adult material. Issues, pull requests, screenshots,
and test fixtures must not contain sexually explicit images or links to them.
Use generated placeholder covers and fictional titles, as the existing tests and
`npm run screenshots` do. Also remove passwords, Kavita Auth Keys, E-Hentai
session cookies, API keys, and webhook URLs from anything you post.

## Development setup

You need **Node.js 26.13.1 or newer** and **npm 12**, which CI uses
(`npm install -g npm@12`). Then:

```bash
npm ci
npm run dev
```

`npm run dev` starts the Vite frontend with hot reload and a backend that reloads
changed source files and applies pending migrations at startup, so source
changes need no build or restart. `npm run build` produces the frontend, the
backend, and the precompressed Brotli/gzip assets the production server uses.

`npm run dev` loads `server/dev.env`, which sets `DO_NOT_TRACK=1`, so
development copies send no anonymous usage report; run it with `DO_NOT_TRACK=0`
to test the reporter. `npm start` first checks for a report after 10 minutes.
A fresh install waits for the notice on Home. Set `DO_NOT_TRACK=1` in its
environment to keep it out of the numbers. The tests and the browser-test
server never start the reports.

See [docs/architecture.md](docs/architecture.md) and [GLOSSARY.md](GLOSSARY.md)
for how the code is organized and the terms it uses, and the
[user guide](docs/guide.md) for how each feature behaves.

## Checks

CI runs these on every pull request, along with the browser tests. A pull
request that changes only Markdown files, `docs/` or `LICENSE` gets just the
format check. A pull request must be up to date with `main` before it merges, so
CI doesn't run again on `main` after the merge.

```bash
npm run format:check
npm run lint
npm run typecheck
npm test
npm run build
```

The pre-commit hook lints and formats the staged files. The pre-push hook runs
lint and typecheck; run the tests that cover your change yourself before
pushing (`npm test`, or single files with
`npx tsx --test test/<name>.test.ts` inside `server/`, and
`npx tsx --tsconfig tsconfig.node.json --test test/<name>.test.tsx` inside
`web/`), and CI runs them all. `npm run typecheck` covers the test files as well
as the app.

Web component and hook tests are `web/test/*.test.tsx` files rendered with
Testing Library on happy-dom. Import `./dom.ts` before anything else in them; it
sets up the DOM and Testing Library's cleanup. For interface
changes, also run the browser tests with `npm run test:e2e` after installing
Chromium once with
`npm exec --workspace @h-tosho/web -- playwright install chromium`. They build
the app and start up to three isolated servers, one per Playwright worker, each
with a fresh temporary database and without download workers or scheduled jobs.
They use ports 18787 to 18789; to run them from several checkouts at once, set
`E2E_PORT` to another first port, at least three apart. `npm run screenshots`
regenerates the README screenshots from one such server, using fictional sample
data.

The app refuses changes that come without the web app's header. In server tests,
wrap the app as `asWebApp(createApp())` (`server/test/helpers/webApp.ts`); in
browser tests that change something through `page.request`, import `test` from
`web/test/e2e/webApp.ts`.

Tests must not contact real providers or download real galleries. Stub network
calls the way the existing tests do. Tests must not sleep through real rate
limits or polling intervals either: shorten them through the timing objects the
modules export (`anilistPacing`, `nhentaiRateLimits`, `malPagePacing`,
`kavitaScanTiming`, `coverRepairTiming`, `cutOffEditionTiming`), and answer every request the code
makes, because an unanswered one is retried for 1.5 seconds.

### Docker image check

CI checks both `linux/amd64` and `linux/arm64` images on non-docs pull requests
and before publishing any release tag. To run the same check locally for either
architecture, build the candidate and pull the last stable release under
separate names.

```bash
docker build --platform linux/amd64 -t h-tosho:check .
docker pull --platform linux/amd64 ghcr.io/hiranaka99/h-tosho:latest
node scripts/check-image.mjs --platform linux/amd64 \
  --image h-tosho:check --previous ghcr.io/hiranaka99/h-tosho:latest
```

For ARM64, use `--platform linux/arm64` throughout. If the last stable release
only supports amd64, keep `docker pull --platform linux/amd64` and add
`--previous-platform linux/amd64` to the check command.

The script uses local images and disposable volumes. It starts the candidate
on an empty volume and on one where the previous release created an account.
Each server must report the expected sign-in status and stop cleanly, and the
candidate must load `sharp`, its image decoder. The
containers have only loopback networking and set `DO_NOT_TRACK=1`.

## Pull requests

- Keep each pull request focused on one change, and add or update tests for it.
- Start commit messages and the pull request title with a type, such as `feat:`,
  `fix:`, `perf:`, `docs:`, `refactor:`, `test:`, `ci:`, or `chore:`.
- Include before and after screenshots for visible interface changes, using
  sample data. If the README screenshots change, regenerate them with
  `npm run screenshots`.
- Don't edit `CHANGELOG.md` or version numbers. They are updated when a release
  is prepared.

## Releases

Publishing a GitHub release (not just pushing a tag or saving a draft) runs the
[release workflow](.github/workflows/docker-release.yml). It builds the tagged
commit and checks the image on both `linux/amd64` and `linux/arm64` before
pushing that multi-platform image to `ghcr.io/<owner>/h-tosho`. It also attaches
the in-app update bundle to the release. It signs in with the built-in
`GITHUB_TOKEN`, so no repository secrets are needed.

A stable release tagged `v2.14.0`, for example, publishes the image tags
`v2.14.0`, `2.14.0`, and `latest`. Prereleases get their version tags but don't
move `latest`. A new GHCR package starts out private; change its visibility in
the package settings so others can pull it.

By contributing, you agree that your contributions are licensed under the
[MIT License](LICENSE).
