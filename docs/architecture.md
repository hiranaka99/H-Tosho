# Application ownership and maintenance

Where each responsibility lives, and the rules each owner keeps. User-facing
behaviour is documented in the [README](../README.md) and the
[user guide](guide.md); release history is in the
[changelog](../CHANGELOG.md).

## Contracts, jobs and persistence

- `server/src/contracts/` defines job commands, download snapshots, pure
  metadata rules and the Doujin Provider descriptors. The frontend imports
  shared types, preview rules and descriptors without importing server I/O.
- `jobs/queue.ts` validates every enqueue, owns job conflicts, and stores
  immutable command JSON separately from execution state. Read APIs project
  legacy history without writing it. `jobs/storage.ts` keeps invalid saved
  commands inspectable and prevents execution.
- `jobs/revision.ts` is Task change tracking: a `trackTopic()` revision bumped
  by every write to a Task row, whether the queue, a job-type module writing
  recorded state (Protected Merge) or the Kavita connection swap makes it.
  `GET /jobs` tags the Task list with it and answers an idle poll `304` before
  reading any Task row; reuse `taskRevision()` for anything else built from
  Task rows. `onTaskRowChange()` reports the individual rows written: the
  queue's bounded cache of hydrated **Settled** Tasks evicts on it, so list
  polls while other Tasks run reuse them without reading their rows again.
- A Task's recorded display context keeps a sample of at most 50 affected
  series plus `seriesCount`, the full count, so library-wide Tasks stay small
  to read. Execution never reads it: a Task's targets are its command's own.
  History recorded before the sample stays readable as it was.
- `jobs/executor.ts` dispatches validated commands to focused handlers.
  Read-only jobs (`scan-matchable`, `refresh-matched`, `check-watched-searches`,
  `clear-overrides`, `find-better-editions`) take no library ownership and do
  not invalidate the duplicate-library cache.
- `db/schema.ts` is the schema authoring source, including defaults and indexes.
  `db/migrations.ts` bootstraps from those declarations and runs all pending
  numbered upgrades in one transaction, so a failed upgrade changes nothing.
  Before anything touches an existing database with pending migrations,
  `initDb()` has `db/upgradeCopy.ts` write a copy to `backups/` in the data
  folder; a failed copy stops startup (`UpgradeCopyError`). Because failed
  upgrades change nothing, restarts that retry one can't push the original
  data out of the two copies kept. `bootstrap.ts` records the copy a
  rolled-back bundle made. Add an explicit new migration for changes to
  existing installations; never rely on bootstrap to alter an existing table or
  edit an already-applied migration. Legacy filename imports retain ownership,
  approvals and job checkpoints.
- `services/auth.ts` owns the account and its sessions. The `auth_sessions`
  table keeps a SHA-256 hash of each session token and its expiry, 30 days
  after sign-in, so sessions outlive a restart. Credentials and sessions are
  read from the database on every request and never kept in memory, so a change
  made by another process on the same data folder counts at once. Replacing the
  credentials deletes every session in the same transaction, and a sign-in
  stores its session only while the credentials it was checked against are still
  current. The daily database maintenance deletes expired sessions.
- `lib/webAppOnly.ts`, mounted in `createApp()` ahead of every route, refuses
  any request other than `GET`, `HEAD` or `OPTIONS` without the
  `X-H-Tosho-Web-App` header (403, `code: "not-from-web-app"`), including
  sign-in and setup. Browsers can send the session cookie from a page on
  another port, but adding this header across origins requires a CORS preflight.
  H-Tosho grants no such permission. The check ignores `Host` and `Origin`,
  which reverse proxies can change. Keep new GET routes read-only.
- Four queries support both GET and POST at the same path. The web app uses
  `requestRefresh()` to POST when Identify can save a new score, a Field Policy
  check can finish a Protected Merge, a Kavita status check can remember the
  server's installation ID, or recommendations can generate today's picks and
  record their history. GET only reads, returning an empty list of picks if
  today's set isn't ready yet.
- `resetPassword.ts` is the command that replaces a forgotten password, run
  beside the server and also from an in-app update's own files. It opens the
  database with `openDbAsIs()`, never `initDb()`, so it can't upgrade it, and
  refuses one with pending migrations.
- Matches, approvals and library overrides are scoped to the Kavita server
  address (`services/kavitaState.ts`); newer library tables carry an explicit
  `connection_key` instead of joining the legacy table swap.
- The saved connection keeps the installation ID Kavita reports (`installId`),
  learned from the connection test, or from the next `scan-new` or
  `scan-matchable` Task on installs that have none yet. When an address change
  is saved and the new address reports the same ID, `services/kavitaServerMove.ts`
  moves the server's records there in the save's transaction: every table in
  `db/schema.ts` with a `connection_key` column, and the address inside stored
  Tasks. A new such table is covered without a change there, unless what wins
  over a row already saved at the new address takes more than its unique index
  (as for Field Policies and Baselines, in `combineWithSaved()`). Saved records
  known to be of another installation move to a separate key under its ID
  until it returns, including when a replacement uses the same address.
  Status polls only fill in missing IDs. When either ID is
  missing, `POST /kavita/connection` saves nothing and replies
  `askSameServer: true`; the client repeats the whole request, key included,
  with the user's answer as `sameServer`. Two known IDs override an answer, and
  the first connection never asks.
- `db/revisions.ts` keeps in-process write revisions for the tables Home is
  built from. `initDb()` installs temporary triggers on the open connection
  that report every write to them, whichever module makes it, so no write site
  bumps a counter by hand; they are never stored in the database file. A
  revision only grows, and a rolled-back write still counts (one needless
  re-read, never a stale reply). `routes/api/revalidation.ts` turns them into
  weak ETags (`Cache-Control: no-cache`), tagged with a per-process id so a tag
  from an earlier run never matches: `GET /home/matches`, `/home/updates` and
  `/home/activity` answer `304` before reading anything else. When a tracked
  table gains a Home reader, add its trigger there. A module that memoizes its
  own rows registers its topic and triggers with `trackTopic()` instead
  (`module:<name>` topics), so `revisions.ts` names no other module's tables
  or job types; registration installs them on the open connection and every
  later one, and bumps the topic so nothing memoized earlier is reused. A
  trigger may also name the row it touched (`rowId`, such as `NEW.id`): the
  module's optional `onRowChange` listener receives each id, even for a write
  that later rolls back, so the module rereads only those rows.

## Library mutations and archives

- `lib/mutations.ts` coordinates overlapping series work. Broad scans, merges,
  series deletion and path-only edits require exclusive library ownership;
  independent explicit series, including deleting one archive of a series, can
  run concurrently.
- `lib/cbz.ts` coordinates complete archive edits and publishes through unique
  staging files. Downloads reserve their output paths; folder merges and
  deletion use the same coordinator with ancestor/descendant conflicts.
  Waiting for ownership is cancellable.
- `kavita/libraryPaths.ts` is the Library Path Mapping module and owns
  filesystem translation. Its entry is `createPathTranslator(source?)`: it
  reads the mappings once (by default from the downloader settings; Protected
  Merge passes its settings port) and returns a translator with `toHost`
  (mapped, or Kavita's own path), `toHostOrNull` (mapped, or null for callers
  that branch on an unmapped path), `toKavita` (the inverse, mapped or the host
  path) and `hostRoots()` (each mapping's host folder as configured). An
  operation creates one translator at its start, so a settings save during it
  cannot mix two versions of the mappings. The directions are deliberately
  asymmetric. Kavita→host follows the remote filesystem's case rules (Windows
  drive and UNC `//server/share` roots case-insensitive, POSIX case-sensitive;
  a POSIX root shaped `//host/share` is indistinguishable and reads as UNC),
  takes the most specific root, refuses `..` and `.` segments and results
  outside the mapped folder, and resolves no symlinks. Host→Kavita resolves
  symlinks on both sides, compares by plain host containment and joins with
  `/`, so a Windows Kavita root yields mixed separators (`Z:\Manga/sub`).
  Two mappings may share a host folder; host→Kavita then answers with the
  first in mapping order. The remote-root
  identity and dot-segment rules live in the leaf `kavita/remoteRoots.ts`,
  shared with settings validation: saving a mapping whose Kavita root
  duplicates an earlier one is refused, while loading stored settings drops
  that later mapping (translation never used it) instead of resetting the
  downloader settings. The series-folder resolver and ownership matcher
  entries in the same file still take the mappings as a parameter, and
  `services/seriesFiles.ts` reads them for itself, once per lookup. It returns
  the translator of that read with the folder (`paths`), and callers such as
  `services/seriesDeletion.ts` use it for every later step, so the folder, its
  trusted roots and the series' files come from one version.
- `kavita/scans.ts` distinguishes completed, unavailable and timed-out waits;
  callers retain operation-specific verification in `libraryOperations.ts`.
  Inside the grace window (15 s by default) polling ramps up from 0.5 s, 1 s,
  2 s and 3 s to the caller's interval, so a fast scan is noticed within
  seconds; after it, the interval starts at the caller's and grows by half
  each poll, up to 15 s. An idle
  status counts as finished once a task was seen running or the grace window
  has passed. A caller's `verify` can end the wait earlier: once Kavita reports
  idle and the settle time (`DEFAULT_SCAN_SETTLE_MS`, 1 s) has passed since the
  wait began, a `verify` that finds the expected change already indexed counts
  as completed; a false or failed check keeps waiting.

## Metadata matching and sync

- `services/sync.ts` owns the common automatic/manual application flow and
  atomic match/history persistence. `contracts/metadata.ts` supplies shared
  preview and application rules. `services/unmatch.ts` uses the same mutation
  boundary. The applied provider metadata is stored on the match row
  (`series_matches.metadata_json`).
- `match/normalize.ts` scores a series name against a **Metadata Provider**
  title. `compareTitles()` ignores trailing volume, chapter, episode, issue and
  part markers (whole words with nothing but their number after them), but
  compares part numbers when both titles name one. A title contained in a longer
  one scores by the share it covers; one that is the whole title or subtitle
  around a separator is always worth suggesting. The result also carries the
  score of the titles as written and whether their part numbers agree.
  `autoMatch()` orders equal scores by the titles as written, and returns that
  comparison for the best candidate (`bestTitles`) and the candidates still tied
  with it (`equallyGood`).
- `matchingLibrary()` in `services/settings.ts` resolves the type for matching
  Tasks, Home suggestions (including download discovery) and Identify.
  The library's `contentType` setting in `library_overrides.content_type`
  moves with its other overrides. The default `automatic` follows Kavita's
  media format (Light Novel and Book are distinct). Explicit `light-novel`
  and `manga` choices override that format for future searches.
  For `NOVEL`, `autoMatch()` reports unsupported providers in `skippedProviders`
  and only scores novel results. For `MANGA`, a novel loses a title tie and
  cannot end the provider search early. A pasted URL bypasses search and gets
  its type from the entry's metadata.
- Two bars decide what happens to a candidate. `AUTO_MATCH_THRESHOLD` (72%) is
  worth suggesting. `autoMatch()`'s `certain` also needs `CERTAIN_TITLE_SCORE`
  (97%), part numbers that are the same or absent on both sides, and no equally
  good candidate. The matching Tasks (`matchAndApply()` in `jobs/executor.ts`)
  apply only a certain match; otherwise they save the candidates as a **Match
  Suggestion** and report the series as `suggested`. An uncertain search never
  replaces a match already in `series_matches`. Providers are searched in
  priority order across all eligible sources. Tied entries from different
  providers need review, even when their numeric IDs coincide, unless
  `SearchResult.sameWork` links them: MangaDex names AniList and MyAnimeList
  ids, and AniList names MyAnimeList's. All tied entries must then be linked to
  the one from the first provider, which is applied. An entry marked `oneShot`
  loses a title tie when Kavita counts more than 150 pages, and a `colored` one
  when the series' name doesn't mention colour. The AniList and MyAnimeList ids
  Kavita stores for a series (`KavitaSeries.providerEntries`) mark candidates
  `idInKavita`. When there is one, only such a candidate can be certain: it needs
  72% and no part conflict, and loses to a better near-exact title. If no search
  returned one, `autoMatch()` reads the entry by its id. A candidate that names
  another entry than Kavita's ids is never certain. `kavitaEntries()` drops the
  ids once Metadata history shows H-Tosho wrote the link to one of them, because
  Kavita+ derives ids from web links. `matchAndApply()` never
  applies a work the user rejected on Home. Identify
  returns current scores without changing stored scores. `sync-series` re-applies the recorded
  match instead of searching.
- `services/titleChoices.ts` resolves every provider-title write (identify
  dialog, automatic sync, auto-match): `seriesTitleChoices()` lists the
  provider's title options with their Edition-Labelled versions and picks the
  default, and `resolveAppliedTitle()` checks a selected title against them.
  `services/titlePreferences.ts` owns the per-series plain-title choice in
  `series_plain_title_choices` (connection-scoped; a row means the curator last
  applied the title without its Edition Label). `applyResolvedSeriesMatch` sets
  or clears it only for an explicitly selected title; automatic writes read it.
- `services/kavitaLocks.ts` decides which native Kavita locks are the user's.
  H-Tosho locks what it writes and Kavita does not say who set a lock, so
  `userLocks()` checks the series' `metadata_operations` since its last unmatch.
  Later syncs can update fields H-Tosho wrote. Retry sync can also finish a
  failed Apply & Sync using its selection, but a fresh match cannot reuse it.
  A matched series without this history counts as already applied for backwards
  compatibility. For automatic applies (`confirm: false`, including `sync-series`),
  `applyResolvedSeriesMatch` treats the user's locks like Protected Fields and
  lists both in `keptProtected`. Apply & Sync uses only the Field Policy.
- The title language (`titleLanguage` in `key_value_store`: `english`, `romaji`,
  `native`, `provider` or `keep`, with an optional per-library override in
  `library_overrides.title_language`, added in migration 41) decides the default
  title. `titleLanguageFor(libraryId)` in `services/settings.ts` is the one
  place that resolves it. Metadata Providers report `titlesByLanguage`, and
  `titleInLanguage()` in `contracts/titleLanguage.ts` picks from it with the
  fallback order. With `keep`, automatic applies exclude `title`, provider
  update checks propose no title change (`proposedTitle()`), and
  `seriesTitleChoices()` marks `keepCurrentTitle` so the identify dialog starts
  with Title unchecked while leaving every title selectable. A missing setting
  means English; migration 37 stores `provider` for installs that already have
  an account or a Kavita connection. The metadata stored with a match keeps
  `appliedTitleFrom`: the title language it followed, or `picked`. Because
  `library_overrides` is a connection-scoped live table, per-library title
  language overrides move with the server through `services/kavitaServerMove.ts`
  and `services/kavitaState.ts`, and `library_overrides` triggers invalidate
  `GET /home/updates` ETags. When a library has no provider order of its own,
  saving a title preference stores JSON `null` in `priority_json` so it keeps
  following global provider order. An explicit array stays local.
- `services/seriesFiles.ts` finds a Kavita series folder with its CBZ files.
  Callers declare intent and the module picks the lookup. Writes (deletion,
  ComicInfo title rewrites, first-page cover uploads) require the exact Kavita
  folder or an explicit Library Path Mapping. Read-only listings may also
  discover the folder under the library root or the shared download directory
  when no mapping applies. Every lookup takes the Kavita libraries the caller
  holds (`client.getLibraries()`, cached for 30 seconds per Kavita connection,
  for a caller holding only a client) and an explicit depth. The scan reads up to 3
  levels of subfolders either way; depth decides which unreadable folders make
  the series unavailable: `root` only the series folder, skipping unreadable
  subfolders, `recursive` (series sync) any of them. When a folder is
  unavailable the module writes the whole message (the Kavita folder, then the
  mount or mapping advice) and every caller reports it as given. Kavita reports
  the first folder below the library root, so several series can share one.
  Callers therefore get only the files Kavita records for the series
  (`chapters-by-series`, mapped to host paths), with the others in `unlisted`;
  a folder that holds archives but none of the series' own is unavailable. Title
  rewrites and first-page covers use `resolveOwnSeriesArchives()`; the
  archive-listing route (ComicInfo editor, merges, previews) and series-scoped
  Better Edition Search use `listOwnSeriesArchives()`, the one that may discover
  the folder. `seriesOwnsFile()` tells the `edit-comicinfo` Task whether an
  archive is the series' own before an edit that would also rename the series.
  Only deletion reads the unfiltered `resolveSeriesArchives()`, because it
  reports on every file.
- `services/seriesDeletion.ts` decides what may be deleted of a series. The
  delete Tasks and the routes the Libraries dialogs read
  (`GET /cbz/series/:id/deletion` for "Delete files",
  `GET /cbz/series/:id/deletable-archives` for "Delete one file") both ask it, so
  a dialog never offers what its Task refuses. The folder comes from
  `resolveSeriesArchives()` and must lie strictly inside a trusted root by
  canonical path (`canonicalPath()`), so a folder Kavita reports in other letter
  case still passes on Windows. Several series can share a folder, so a file must
  also be one Kavita records for the series (`chapters-by-series`).
  - "Delete files": `planSeriesFilesDeletion()` applies that test to the whole
    folder, in every format and at any depth. A folder or subfolder that holds the
    series' files and otherwise only side files (covers, metadata and system
    files) goes with them; everything else stays. When the folder holds files but
    none is the series' own, the deletion is refused. The Task plans again once it
    holds the folder, and deletes file by file, so a file that arrives meanwhile
    survives.
  - "Delete one file": the Task waits up to two minutes for Kavita to drop the
    file, so its Settle refreshes from current data; otherwise its result carries
    `rescanPending`.
- `services/matchSuggestions.ts` discovers candidates for unmatched series
  without applying metadata. The `scan-matchable` job runs daily and on demand;
  suggestions and candidate rejections persist separately from accepted
  matches, scoped to the Kavita server address. Listing reads the suggestions
  first and only the matches and rejections of those series.
- `services/libraryBaselines.ts` owns each library's **Baseline**, which the
  `scan-new` job consults: it applies matches only to series that are neither in
  the Baseline nor in `series_matches`. `library_baselines` (migration 35) has a
  row per `connection_key` and library whose Baseline is recorded, even an empty
  one, and `library_baseline_series` holds its series. A scan that meets a
  library without a row records one and applies nothing there. It waits for the
  next scan when Kavita's own scan did not complete, since a partial listing
  would make the rest of the library look new. Turning **Auto-match new series**
  on (`PUT /libraries/:id/override`, or `clear-overrides` on a library where it
  was off) replaces the Baseline from a live Kavita listing.
  `match-unmatched` ignores Baselines.
  On upgrade, `db/upgradeBaselines.ts` reads the retained completed `scan-new`
  Tasks of the current and every saved server. A scan of one library gives that
  library an empty Baseline, including a global scan whose saved Task context
  names the only library. Older multi-library scans lack that list, so the
  server gets a marker row (`library_id` 0) with the time it finished, and a
  library counts as covered when one of its series has a match record from
  before then. A covered library with no such series starts with a Baseline.
- `services/matchRefresh.ts` runs the scheduled `refresh-matched` job (every
  `matchRefreshIntervalDays`, default 7, 0 off; also on demand from Home and
  Settings). For each matched series it re-reads exactly the matched provider
  entry; it never searches, so a new or better candidate never produces an
  alert. `contracts/matchUpdates.ts` diffs that entry against the applied
  metadata, ignoring protected fields, values the provider stopped returning,
  removed tags (tags merge additively) and any title the user chose from the
  applied title options. The title it compares is the one in the title language;
  when the setting changes or a provider promotes an alternative to the
  preferred title in that language, `proposedTitle()` also reports a title
  that was already offered, unless the user picked the applied title or Kavita
  shows the new one. `match_updates` keeps the latest provider state and a
  fingerprint per series; changes are recomputed on read, so Apply & Sync,
  unmatch, a rematch or new protection resolve an update immediately. Each
  series' diff is memoized until its match, Field Policy or stored provider
  state is written again (`seriesRevision()`), so an unchanged update is not
  parsed and diffed on every read.
  Dismissal hides one provider state until it changes; Discord announces each
  state once and never replays a backlog. The job writes nothing to Kavita.
- `services/seriesArtists.ts` owns library series search metadata: the
  artists (pencillers, inkers, writers) and tags each Kavita series' own
  metadata gives the library view. It reads memory, then the saved row in
  `series_search_metadata` (keyed by `connection_key` and Kavita series id),
  then Kavita, so after a restart a library answers from saved rows without
  one Kavita request per series. The refresh window is 1 hour for memory and
  saved rows alike: older entries are served at once and re-read in the
  background, 4 at a time; only series with neither wait on Kavita. Only
  definitive answers are saved, one transaction per library load: a
  successful read, or a 404 as no artists and no tags. Tags keep `[]` (no
  tags) apart from `null` (unknown). Transient failures, and reads that
  started before a connection change or a series invalidation, are never
  saved. `invalidateSeriesArtists`, called after H-Tosho's own metadata
  writes, also deletes the series' saved row for the current connection. A
  connection change only clears memory; the daily database maintenance
  deletes rows not read from Kavita for 30 days.
  Each row also keeps the series' genres (`genres_json`; NULL on rows saved
  before genres were kept) and web links (`web_links`), so recommendation taste
  signals can start from it: `loadSavedSignalMetadata()` serves them rows read
  within the same hour, and a seeded signal counts as read when its row was.
  `onSeriesArtistsInvalidated()` tells the signals module about each
  invalidation.
- `GET /kavita/status` (`routes/api/kavita.ts`), which the connection
  indicator polls from every open tab, reuses its last connection test for 30
  seconds, errors included, and concurrent polls share one in-flight test.
  Saving a connection (`POST /kavita/connection`) tests it first, replaces the
  cached test with that one and returns its version and error, so Settings shows the
  saved connection's state from the save response and the next poll makes no
  second outbound test. Any other change to the connection setting clears it.
  Saving and testing a connection use the stored Auth Key only for the address
  it was saved for (`keyForAddress()`); another address without a key is refused
  before any request is sent to it.
- Kavita library cache: `KavitaClient.getLibraries()` (`kavita/client.ts`)
  shares Kavita's library list across every client of one connection (base
  URL and Auth Key), since requests and Tasks each build short-lived clients.
  Kavita's latest answer is kept for 30 seconds from when it came; a caller
  with no answer to use shares the request in flight. `fresh: true` (for a
  caller whose writes trust the library roots) always asks Kavita and stores
  its answer; a failed request leaves the earlier answer in place. A
  connection change clears every connection's entry.
- Kavita server-info cache: `KavitaClient.getServerInfo()` (`kavita/client.ts`)
  shares Kavita's install id and version across every client of one
  connection, kept for 60 seconds from when Kavita answered. Concurrent
  lookups share the request in flight; a failed request is not kept, and a
  connection change clears every entry (an answer arriving after the change is
  not kept either).
- Library series listing cache: `services/librarySeriesListings.ts` keeps each
  `GET /kavita/libraries/:id/series` reply (its JSON, weak ETag and each
  compressed form once asked for) for 8 seconds, at most 16 listings, least
  recently used evicted first (`lib/boundedTtlCache.ts`), so reopening
  Libraries or returning from a dialog skips the Kavita fan-out. Concurrent
  requests share one build. Match writes (`upsertMatch`) and series metadata
  or cover invalidations drop the listings that show the series; a Kavita
  connection change, and the Settle of any Task that can change a listing,
  drop every listing. Tasks that write only suggestions, provider state,
  library settings or finds (`LISTING_NEUTRAL_TASKS`) leave them, as the web
  Settle tracker leaves the shelves. A build that started before an
  invalidation, or that stood in for a failed read, is not kept.
- `services/downloadDiscovery.ts` queues persistent `scan-downloaded` jobs after
  publication, imports only the output folder through Kavita's path mappings,
  waits for indexing, and scopes candidate discovery to the resulting series.
  Merge-owned downloads enqueue discovery only after their final merge publishes.
- `providers/anilistClient.ts` serializes AniList calls across all workflows,
  paces requests below its documented degraded limit, and respects response
  quota and cooldown headers. Bounded retries and abort signals cover both
  queued and in-flight requests; recovered rate limits are not recorded as
  failed searches.
- `contracts/artists.ts` shares artist identities, paginated results and safe URL
  parsing. Optional provider artist methods back the authenticated artist
  routes; MyAnimeList people/works read public MAL pages with shared pacing and
  a bounded five-minute HTML cache, and credentials remain on official MAL
  metadata calls. `ArtistWorksBrowser` keeps provider selection and pagination
  inside IdentifyModal and sends chosen works through its existing review and
  application flow.

## Field protection and merges

- `services/fieldPolicies.ts` stores revisioned, connection-scoped protected
  fields. Provider sync, title/CBZ rewrites, covers and unmatch skip protected
  fields at execution time, not only in the review UI.
- `merge/` is the **Protected Merge** module (see the
  [glossary](../GLOSSARY.md)). Callers import from `merge/index.ts` only: the
  wired `protectedMerge` instance (`preview`, `registerMergedDownloads`,
  `guardDownloadPublication`, `executeMergeJob`, `recoverSeries` /
  `recoverSeriesWithinLock`, `jobLifecycleHook`), `ProtectedMergeError` for
  HTTP status mapping, and the types in `merge/types.ts`. Kavita, settings,
  the download queue, jobs and the library index reach the module through the
  ports defined there; tests build their own instance with
  `createProtectedMerge()` and in-memory adapters.
- Inside the module, `authority.ts` resolves indexed source/target **Field
  Policies** and XML title effects for library, path-only and gallery merges
  before publication. `stateStore.ts` keeps server-derived identity, policy
  union and **Move Intents** in `jobs.state_json`, never in the command, and
  updates every attempt in a **Retry Family** together; archive hashes reconcile
  unfinished moves after restart. `staging.ts` waits for downloads outside
  library ownership, then the commit runs under exclusive ownership.
  `verification.ts` rescans until every moved archive is indexed.
  `MergeAuthorityCache` in `authority.ts` reuses Kavita library, series and
  chapter listings for five seconds during preparation. During exclusive
  publication it keeps them until explicit refreshes at cleanup and scan
  checkpoints. Each recheck reads Field Policies and verifies local paths.
  ComicInfo can be reused only while the archive's file identity, size and
  modification and change times still match. Verified
  regrouping transfers current source/target protection before later sync;
  late-index recovery is idempotent and does not resurrect a deliberate later
  unlock. Merge name confirmation uses actual post-write readback. ComicInfo
  authoring remains explicit, protection-preserving and series-journaled.
- Field Policy reads (`GET`/`PUT /series/:id/field-locks`, metadata restore)
  run late-index recovery first (`recoverSeries`). `stateStore.ts` caches each
  connection's incomplete merge rows until a merge row's type, status, command
  (`payload_json`) or retained state (`state_json`) is written, so with nothing
  pending a read runs no `json_extract` scan. Only merges that name the series
  (target, source, identity, policy or archive) or share its folder are
  considered, and their disk checks are asynchronous. A series a merge does
  not name can share its folder only if Kavita created it after the merge
  claimed protection, so each merge records the highest Kavita series id it
  saw then (`seriesIdCeiling`; Kavita never reuses ids): an older series makes
  no Kavita call and no recovery disk call. A newer one (a possible regroup),
  or any series while a merge saved before the ceiling is pending, costs one
  Kavita series read; if Kavita cannot answer, the read goes on without folder
  matches and the merge stays pending.
- Generic code stays merge-free through three seams. `jobs/lifecycle.ts` lets a
  job type seed its initial state, hydrate it, carry it into retries, refuse
  retry or clearing, and release resources when a job stops or settles; Protected Merge
  and metadata restore register hooks there. `downloader/publishGuard.ts` lets
  the engine publish every download, CBZ or folder, through the installed
  Protected Merge guard; without one, a download that belongs to a merge fails
  instead of publishing unprotected. `db/revisions.ts` `trackTopic()` lets
  `stateStore.ts` register the triggers behind its incomplete-merge cache. The
  first two are installed when `merge/index.ts` loads, the third when
  `stateStore.ts` loads; the server entry imports the module, so they are in
  place before startup runs.

## Metadata history and restore

- `services/metadataHistory.ts` captures connection-scoped before/observed-after
  snapshots before local or remote mutations. Retention keeps 180 days plus the
  latest 20 finished operations per series, independently of Task cleanup.
- `task_matches` records each applied series and its operation ID independently
  of the Task's display sample. Rows move with their Kavita connection and
  are removed when the Task is pruned or cleared. They survive history expiry
  so the preview can explain gaps. Task details expose `canPreviewUndo` only
  after the Task settles. `GET /jobs/:id/undo-preview?after=<seriesId>` checks
  20 series per page, three at a time, against current Kavita values, indexed
  archives and retained covers. It creates no restore plan or image backup.
- `POST /jobs/:id/undo` takes the reviewed series from all pages, their
  one-time unlocks and cover conversion consent. The `undo-task` executor
  rechecks each review against fresh installation identity, metadata,
  identification, protection, archives and covers inside the mutation boundary.
  Each series gets a separate restore plan and linked history entry under the
  same Task. Cancellation takes effect between series. After verification,
  restoring the previous match and plain-title choice, marking the restore
  for lock attribution and adding the series to its library’s Baseline share a
  transaction. Migration 43 adds before and after identification snapshots
  on metadata operations. A cleared match ends attribution for both fields
  and covers. A restored previous match excludes the undone apply from
  lock attribution and subsequent unmatch cleanup. A library without a Baseline starts from its current listing.
- `services/metadataRestore.ts` owns short-lived reviewed previews, atomic
  idempotent approval/Task creation, durable pinned plans, expected-state
  checks, and linked restore operations. `contracts/metadataRestore.ts` shares
  field mappings and exact-value availability.
  `KavitaClient.restoreSeriesMetadataExact()` performs single-attempt writes
  with freshly read DTOs, exact list replacement, native-lock preservation, and
  verified readback. It does not use provider aggregation or change accepted
  matches. External-client races are best effort, not conditional writes.
  Kavita v0.9.0 normalizes null text, summary/list whitespace and web links, and
  ignores release years below 1000; those historical values remain explicitly
  unavailable
  ([series endpoint](https://github.com/Kareadita/Kavita/blob/v0.9.0/Kavita.Services/SeriesService.cs),
  [year validation](https://github.com/Kareadita/Kavita/blob/v0.9.0/Kavita.Common/Helpers/NumberHelper.cs)).
  Server-derived age-rating changes are detected as review-required partial
  work, not reported as selective success. Finalized or ambiguous restore plans
  never replay blindly; queued never-started plans survive restart.
- `services/metadataArchiveRestore.ts` resolves current library roots and path
  mappings, requires complete CBZ index/folder agreement, and prepares
  server-only file authority. Complete-file SHA-256, non-XML content SHA-256,
  device/inode, size, timestamp and XML evidence are rechecked under archive
  ownership and immediately before atomic publication. History records archive
  preparation, applying and observed/unverified checkpoints; interrupted
  attempts never replay automatically. Older archive snapshots lacking content
  identity stay readable but cannot authorize XML restoration. Consumed
  previews expire after approval has copied their authority; finalized plan XML
  is released once both linked history records age out.
- `lib/comicInfoRestore.ts` edits selected top-level XML spans without
  rebuilding unrelated XML. Complete document replacement/removal requires
  explicit review; unsafe grouping changes, ambiguous XML and unsupported
  namespaces are rejected. The ZIP writer retains unrelated compressed payloads,
  original headers/extras, attributes, comments and data descriptors, including
  when removing ComicInfo. Title restores pair every indexed CBZ with the remote
  title. The exact title writer temporarily protects an unlocked sort name and
  restores its original native flag with fresh DTO/readback checks, because
  Kavita can derive sort names during rename
  ([upstream controller](https://github.com/Kareadita/Kavita/blob/develop/Kavita.Server/Controllers/SeriesController.cs)).
  Archive-only restores do not trigger a Kavita scan; the next ordinary scan
  reads their XML.

## Cover history and restore

- Cover repair restores a missing Kavita series cover: a forced Kavita
  metadata refresh, then the first page of the series' first readable archive,
  uploaded unlocked, with its own Metadata history entry.
  `services/coverRepair.ts` (`repairSeriesCover`) takes `series:<id>` and runs
  Protected Merge recovery first; it backs the manual "Use first page" action,
  which overrides a protected cover. `services/coverRepairWithinLock.ts` holds
  the lock-free steps for callers that already own the series
  (`repairSeriesCoverWithinLock`) and `repairMissingCoverWithinLock`, the
  automatic repair after unmatch, a finished download and a Protected Merge: it
  skips protected covers and reports a failure instead of failing the
  operation. The series DTO is read once before the refresh: the history's
  before snapshot, the presence check and the cover capture share it. Kavita
  queues the refresh as a background `GenerateCoversForSeries` task, so repair
  waits for that task (idle, then settled for 1 s, as scan waits do) and reads
  the series once: a refresh that finished without a cover falls back to the
  first page at once instead of waiting out the timeout. Where Kavita cannot
  report that task's status (before 0.9.1 its bare status call only knows scan
  tasks, so `isTaskRunning` rejects for other methods), repair polls the
  series instead until a cover appears or 20 seconds pass. Code reachable
  from `merge/` imports only the lock-free module;
  `coverRepair.ts` imports the merge module. A merge checks its cover once per
  Retry Family; one completed by late-index recovery queues that check behind
  the caller's lock.

- `services/metadataCovers.ts` and `coverObservations.ts` retain series/volume
  checkpoints and content-addressed raster BLOBs. Capture is opt-in: a
  validated `HTOSHO_COVER_HISTORY_LIMIT_MIB` (10–16384 MiB) confirms the
  operator's payload budget; unset leaves the existing cover workflow available
  with explicit not-captured history. Each image is capped at 5 MiB, and each
  active capture reserves 5 MiB for readback before admitting its before asset.
  Global accounting includes reservations and deduplicates identical assets
  without evicting any live or pinned history. SQLite/WAL overhead is additional.
- Provider series-cover capture precedes title/archive/metadata writes; each
  cover target rechecks image hash, available native lock and indexed identity
  before upload. Failed preparation skips that cover while eligible scalar work
  can finish; unmatch prepares required series/volume backups before any
  cleanup writes. Unavailable readback is recorded as unverified. Startup
  interruption releases reservations and retains original observations.
- Retained cover handlers are authenticated and scoped by the active connection,
  series and operation reference; a content hash alone grants no access. Binary
  reads are bounded and uncached, served as validated raster types with nosniff
  and private/no-store headers. Cover filenames, identity paths, credentials and
  credential-bearing provider URLs are never asset authority.
- `services/metadataCoverRestore.ts` validates historical volume identity,
  current chapter/file membership, native-lock choices and authorized assets.
  Preview and approved-plan references pin current and source images.
  Supported [cover uploads](https://github.com/Kareadita/Kavita/blob/develop/Kavita.Server/Controllers/UploadController.cs)
  use retained input bytes and explicit conversion consent because
  [thumbnail processing](https://github.com/Kareadita/Kavita/blob/develop/Kavita.Services/ImageService.cs)
  can resize/re-encode them. This is not byte-exact restoration: originals stay
  retained and the actual output is journaled. Missing native volume-lock
  readback requires an explicit Locked/Unlocked choice; API acknowledgement and
  observed flags stay separate.

## Doujin Providers and search

- `services/settings.ts` owns the installation's `doujinFeatures` choice.
  A missing answer means `unanswered`. The upgrade records `on` for existing
  accounts. Signed-in auth replies carry the choice to `useAuth()` so the
  first-run question can precede the app. It and Settings → Sources both
  save through `PUT /api/settings/doujin-features`.
- Only `on` makes `doujinFeaturesOn()` true. At startup and on changes,
  `index.ts` schedules or stops recommendation preloading, the check for
  cut-off editions and Following checks. Switching off cancels Following and Better Edition Search Tasks,
  and the executor checks the setting before either can start. The download
  queue checks before claiming each row, leaving running downloads alone.
  Metadata matching has its own schedule.
- After authentication, `app.ts` rejects gallery routes with HTTP 403 while
  the choice is off or unanswered. The shared Task and media routes check
  the command or cover host. Download streams close when switched off.
  Kavita folder mappings have their own GET and PUT at
  `/api/settings/library-path-mappings`, available in either mode.
- The web app waits for an authenticated `on` before prefetching gallery
  data, subscribing to downloads or showing Discover. Home activity omits
  downloads while off. Its query key and HTTP validator include the choice.
- Each **Doujin Provider** (see the [glossary](../GLOSSARY.md)) is split into
  a pure descriptor and a server-side adapter. The descriptors live in
  `contracts/doujinProviders/` (`hitomi.ts`, `nhentai.ts`, `ehentai.ts`), and
  `index.ts` lists them. Server and web import them from there. A descriptor
  states the Doujin Provider's own facts: its id, display name and colour,
  how its gallery references parse, and how many of its watches a Following
  check searches at once (`watchCheckConcurrency`; Hitomi 3, others 1). It never imports server I/O, and the
  contract suite (`test/doujinProviderDescriptors.test.ts`) checks this. Facts
  that change at runtime, such as the active E-Hentai site, stay in the
  providers payload (`listDoujinProviders`).
- Gallery references: `parseGalleryReference(input, source?)` turns an ID or
  URL into `{ source, galleryId, key }`, or null. Keys are the stored forms
  `hitomi:<id>`, `nhentai:<id>` and `ehentai:<gid>-<token>`. A bare ID counts
  only when the Doujin Provider is already known. Without one, only gallery
  URLs are recognised, so a bare number in All sources search stays
  ambiguous. `galleryReferencesInText()` reads every gallery URL in free text
  such as Kavita web links or ComicInfo `Web`. Duplicate detection, the
  recommendation profile, All sources classification and each adapter's own
  input parsing all read these functions. Do not add link parsing anywhere
  else: add the link shape to the descriptor and a fixture to the contract
  suite.
- Sorts: each descriptor's `sorts` lists the orderings that Doujin Provider
  honours, with their menu labels. The providers payload, the search route and
  the web's sort menus all read it. `offeredSort(source, value)` returns the
  value if the Doujin Provider advertises it, and otherwise `default`. The
  search route and the Downloader's search state use it, so a stale or unknown
  sort falls back without an error. Recommendations may still ask an adapter
  directly for an unadvertised ordering, such as Hitomi `popular`. The All
  sources menu, `UNIFIED_SORTS`, is derived from the Hitomi and nHentai menus
  (the sorts both offer, with their labels), and `isUnifiedSort()` guards it
  on the route and in the web's saved state. The contract
  suite checks that every advertised sort reaches the site as its own
  ordering.
- Capabilities: each descriptor declares
  `capabilities: { watch, recommend, pacedPages, foundByCover }` (Hitomi `watch` and
  `recommend`, nHentai `watch`, E-Hentai `watch` and `pacedPages`, all three `foundByCover`). Callers read the
  flags, or `WATCHABLE_DOUJIN_SOURCES`, `RECOMMENDING_DOUJIN_SOURCES` and
  `canWatchDoujinSource()`, and never check Doujin Provider names. Watch rules
  beyond the flag (E-Hentai's account, request-limit warning and query
  language) live in `contracts/watchRules.ts`, keyed by source. `watch`
  gates creating a watch (`addWatchedSearch`, so the route and Suggested
  Follows alike), the Following feed filter, review, Suggested Follows, the All
  sources `watchQuery`, and the web's Watch button, add-watch form and feed
  filter. Existing watches on a Doujin Provider without `watch` keep
  running. `recommend` gates recommendation candidates and eligibility. The contract
  suite fails when a declared capability lacks the adapter methods it needs
  (`watch`: `search`; `recommend`: `search`, `filterRecommendations`,
  `resolveTagInfo`). Turning a capability on starts at the descriptor flag.
  `pacedPages` marks a source whose page images need a pause between them:
  Gallery Detail's page reader then loads the page on screen before its
  neighbours and drops its requests for pages that were skipped.
- Filter terms and default language: each descriptor module exports how that
  Doujin Provider writes a filter value (`hitomiFilterTerm`: lowercase with
  underscores; `nhentaiQuoted`: quoted; `ehentaiExactTag`: quoted with the `$`
  exact-match suffix), and each descriptor states its `defaultLanguage`, the
  language a search uses when its query names none (English on all three). The
  shared query compiler and the adapters read both from there.
- Uncensored-marked galleries: a descriptor's
  `uncensoredArtistQuery(artist, language?)` is the native query for one
  artist's galleries marked uncensored or decensored, in one language
  (`defaultLanguage` when none is given). A **Better Edition Search** sends it
  to the adapter's paged search unchanged
  ([ADR 0001](adr/0001-better-edition-search-queries-by-artist.md)). The query
  names its language itself, because an adapter's paged search takes no
  language option. The artist is written with that Doujin Provider's filter
  term writer. The wording comes from a live probe of the public sites on
  2026-12-02, without an account:

  |                                | Hitomi                                                       | nHentai                                            | E-Hentai                                                          |
  | ------------------------------ | ------------------------------------------------------------ | -------------------------------------------------- | ----------------------------------------------------------------- |
  | A plain keyword reads          | titles and tags                                              | titles and tags                                    | titles and tags                                                   |
  | Uncensored tag filter          | `tag:uncensored`                                             | `tag:"uncensored"`                                 | `other:"uncensored$"`                                             |
  | A `decensored` tag             | none                                                         | none                                               | none; the keyword `decensored` also finds `other:uncensored`      |
  | Either word in one query       | `uncensored or decensored`                                   | not possible                                       | `~uncensored ~decensored`                                         |
  | Query for artist "Two Words"   | `artist:two_words uncensored or decensored language:english` | `artist:"Two Words" uncensored language:"english"` | `artist:"Two Words$" ~uncensored ~decensored language:"english$"` |
  | A title-only marking is missed | no                                                           | when the title says only "decensored"              | no                                                                |

  What the probe saw:
  - Hitomi: the keyword index lists 79,098 galleries under `uncensored` and
    the `uncensored` tag 78,405, all but 2 of them in the keyword list. The
    695 others are marked only in the title. `decensored` lists 33,704, all
    from titles. The site's own `results.js` reads `or` between two terms as
    "either". Each keyword's whole id list is one read (about 320 KB and
    135 KB). A list never changes within a galleries index version, so the
    adapter keeps a read for 15 minutes per version (`keywordIdsCache` in
    `downloader/hitomi.ts`): a search reads the two lists once, not once per
    artist, on top of each artist's and the language's lists.
  - nHentai (English galleries): `uncensored` returns 11,614, `tag:"uncensored"`
    11,518, `uncensored -tag:"uncensored"` 96 (marked only in the title) and
    `tag:"uncensored" -uncensored` none, so the keyword alone covers the tag.
    `decensored -tag:"uncensored"` returns 294: those are the galleries the
    query misses, about 2.5% of the marked English ones. A second query per
    artist would find them and is not sent. The search has no "either"
    operator: `|` is ignored and `OR` is searched as a word. Because the query
    holds a keyword, the site's search engine answers it, not the exact artist
    listing, which can't filter by marking.
  - E-Hentai: result counts are estimates, so the rows were read instead.
    `uncensored -other:uncensored$` and `decensored -other:uncensored$` return
    galleries marked only in the title (their metadata holds no censorship
    tag), and `other:uncensored$ -uncensored` returns none. The first page for
    `decensored` held 21 galleries without the word in their title, all tagged
    `other:uncensored`. `~uncensored ~decensored` is accepted (but see the
    probe of 2026-12-24 below), and the full
    query for one artist returned only that artist's tagged or title-marked
    English galleries. ExHentai needs an account and was not probed; it is
    assumed to search like E-Hentai.
  - E-Hentai, probed again on 2026-12-24: `~uncensored ~decensored` returns
    only what `uncensored` does. One artist had 17 galleries under it and 35
    under `decensored`; the other 18 say so only in their title. `~` before
    artist terms does ask for any of them, at least ten, and one query has one
    such group, so the marking can't be a second one. The query is read up to
    200 characters: at 219 the last artist was dropped without a word. So
    `uncensoredArtistsQueries()` in `downloader/ehentai.ts` asks for several
    artists with one query per marking, `uncensored l:"english$" ~a:"one$" ~a:"two$"`
    and `decensored -o:uncensored$ l:"english$" ~a:"one$" ~a:"two$"`, and counts
    banned tags towards the 200. For six artists the two found all 47
    galleries that six single queries did, and 21 more, each marked only
    "decensored" in its title.
  - nHentai, probed on 2026-12-24: the listing of an artist
    (`/galleries/tagged`), filtered by language and by the `uncensored` tag or
    title word, held exactly what the search returned, for all seven artists
    compared. A listing can state more pages than it fills: three artists had
    41, 30 and 90 galleries both in it and in the search, but 4, 3 and 7 pages.
    So the adapter ends a listing at the first page that isn't full.

  On every Doujin Provider, a spelling the Better Edition check accepts but
  the query doesn't ask for, such as "un-censored", is missed, and so is a
  gallery that is uncensored but marked nowhere. These gaps are accepted
  (ADR 0001). Results marked only in the title are part of the adapters'
  fixtures (`test/hitomi.test.ts`, `test/nhentai.test.ts`,
  `test/ehentaiSearch.test.ts`); the contract suite checks the artist term and
  the language of every descriptor's query, not its wording. When a site's
  search changes, probe again, change the descriptor and update this record.

- `downloader/hitomi.ts`, `nhentai.ts`, `ehentai.ts` (with `ehentaiClient.ts` and
  `ehentaiGdata.ts`) are the adapters. They take their identity from their
  descriptor and implement native search, metadata and lazy page resolution.
  `services/ehentaiAccount.ts` stores account cookies encrypted (AES-256-GCM)
  with revision tracking; `downloader/ehentaiGate.ts` bounds E-Hentai request
  volume.
- Tag limits: Hitomi search results keep a gallery's first 24 tags, and Hitomi
  gallery details and nHentai results the first 40. A later tag that states a
  censorship edition (`statesCensorship()` in `services/unifiedTitle.ts`) is
  kept as well, after the others, so a gallery with many tags isn't read as
  unmarked, in a search or once it is downloaded. Downloads from before that
  are checked in the background (**Cut-off editions** under
  [Downloads, duplicates and better editions](#downloads-duplicates-and-better-editions)).
- Hitomi gallery-detail cache: `downloader/hitomi.ts` remembers the details a
  search result needs per gallery id (title, artists, groups, series,
  characters, tags with namespaces, gallery type, language, page count, upload
  date, the cover's file hash and extension, and the uncut titles, tags and
  names a phrase is looked for in), in memory for 6 hours, at
  most 5,000 entries, least recently used evicted first. Search and search
  pages read it, so Following checks, recommendations and All sources lanes
  only fetch galleries they haven't seen recently; concurrent detail requests
  still share one fetch. Entries hold no settings: banned tags and excluded
  gallery types are applied when results are built. They hold no cover URL
  either: the cover URL is built from the current `gg.js` routing each time,
  since that routing rotates. Failed detail requests are not remembered.
  Downloads bypass the cache: `getGallery` always fetches fresh details and
  pages (and refreshes the remembered entry).
- Stored Hitomi covers: covers kept for longer than the `gg.js` routing lasts
  (Recommendations, Following, Better Editions) carry a stale base path. The
  cover proxy rebuilds such a URL against the routing table before fetching
  while that table is warm (`routeHitomiImageUrl`), and after a CDN 404
  (`refreshHitomiImageUrl`) tries the cached table first, reloading `gg.js`
  only when that gives the same URL and the table is over 5 seconds old, so a
  grid of 404s reloads it at most once. Only full-size image hosts are
  rerouted: thumbnails (`tn.`) have a fixed address.
- Paged-search caches: single-source search pages (`POST /doujin/search` with
  an offset or limit) always go through the Doujin Provider's `searchPage`; a
  provider without it answers 400, never a slice of one capped search. Hitomi
  keeps each search's ranked gallery ids, and E-Hentai keeps each search's
  walk of list pages (the filtered rows read so far and the site's next
  continuation link, so a later page follows the site's own links in order).
  Both use `lib/boundedTtlCache.ts`: five minutes (the web's search cache), at
  most four searches, least recently used evicted first, and a cap on retained
  ids (Hitomi, 2,000,000) or rows (E-Hentai, 20,000). E-Hentai keys walks by
  site, account revision and compiled search (query, bans, language, sort), and
  a site or account change drops every walk. Concurrent requests share the list
  page being read; a failed read leaves the walk where it was. The read
  carries the signal of the request that started it, so cancelling that
  request ends its wait on the request gate; a request that shares the read is
  not failed by that cancellation and reads the page itself.
- E-Hentai tag suggestions: `suggest` answers repeated lookups for five
  minutes from a `providers/lookupCache.ts` cache of the 256 most recent,
  keyed by site, account revision and the lookup text. Concurrent identical
  lookups share one request on the API gate, each caller keeping its own
  signal: the request is cancelled only when every caller has cancelled, and
  a lookup arriving after that starts a fresh request. Failed or cancelled
  lookups (including an API `error` answer) are never remembered.
- E-Hentai search failures: every search entry point reads its list pages
  through `fetchListPage()` in `downloader/ehentai.ts`, which keeps what
  E-Hentai reported as the kind of the `EhentaiUpstreamError` it throws:
  `quota` (HTTP 509), `rate-limited` (HTTP 429), `denied` (the session was
  refused) and `banned` (the short "Your IP address has been temporarily
  banned" notice sent in place of the page; the message gives the ban's
  duration when the notice states one). Any other refusal is `unavailable` or
  `timeout`. A caller that sends many searches, such as a Better Edition
  Search, stops on the first four and retries the rest.
- Public covers: gallery covers stay raw CDN URLs everywhere inside the server
  (adapter search results, the All sources page cache, watch finds,
  recommendation sets, stored rows). They are made public only on the way out:
  `downloader/publicCovers.ts` (`publicCover`, with `publicUnifiedCovers` and
  `publicWatchCovers` for nested shapes) wraps a cover in the same-origin
  `/media` proxy when the descriptor's `proxiedCoverHosts` says its CDN needs
  it (`coverNeedsProxy`), and every route that returns galleries applies it.
  New gallery routes must do the same. The proxy's fetch rules live in
  `downloader/coverFetch.ts`, whose `fetchCover` the media route
  (`routes/media.ts`) and any server code needing a cover's bytes call: the
  host allowlist, Referer rules, redirect validation, size cap, upstream
  timeout, image sniffing and the cover caches. E-Hentai thumbnail
  hosts get the `https://e-hentai.org/` Referer, and ExHentai's
  (`s.exhentai.org`) get `https://exhentai.org/`. Covers never carry the
  account's cookies. Dependencies point
  one way: no service, downloader or other inner module imports a route
  module; only `app.ts` and `index.ts` wire routes in, and
  `test/publicCovers.test.ts` checks this.
- Cover cache: `fetchCover` serves covers from memory (1 hour, up to 500
  entries within 64 MB), then from disk under `<data dir>/media-cache` (7 days
  from the write), then from the CDN. The disk layer has a 256 MB total byte
  budget (`HTOSHO_COVER_CACHE_MAX_BYTES` overrides it; tests set it small).
  Boot defers indexing sizes and timestamps by 45 seconds
  (`scheduleCoverCacheSweep`). Reads and writes maintain that index. Over
  budget, eviction removes expired entries first. If still over budget, it
  removes the least recently used covers until usage falls to 80% or less.
  Packed entries store the digest for ETag revalidation. Entries
  from older builds kept their type in a `.type` sidecar: a read folds it into
  the entry, and sweeps remove sidecars with their entry or once orphaned.
  Browsers keep proxied covers for a day
  (`Cache-Control: private, max-age=86400`) and revalidate them by ETag.
- Request gate (`downloader/ehentaiGate.ts`): every E-Hentai request waits on
  one of three lanes (list and viewer pages, metadata API, images), each
  starting requests at least 3 seconds apart. Page previews may start a burst
  of 4 close together (`previewBurst`), which only an unused lane earns back,
  so a lane never exceeds its paced rate by more than those requests. A burst
  passes older waiting work at most 4 times, and none follows a cooldown.
  Aborting a waiting request removes it at no cost: `/media` passes the
  browser's abort to `fetchCover`, which cancels an E-Hentai page once nobody
  waits for it. Every other image is still fetched to the end and cached,
  unless its caller passes `cancelFetch` (image comparison does). With
  `keep: false` an image that isn't in the caches is fetched without being
  added to them.
- E-Hentai gallery resolution follows only the same gallery's numbered
  thumbnail continuations and requires a complete, contiguous image list.
  Preview resolution selects the primary viewer image (`#img`); H@H ports are
  permitted only for an origin exposed by that viewer, with public DNS pinned on
  every request and redirect. Session cookies stay on the family site. Artist
  values are quoted in native searches, generated tag links and shared query
  compilation.
- `services/unifiedSearch.ts` owns the All sources search session: one
  compiled lane per Doujin Provider, fetched concurrently with settled-result
  handling, strict cross-provider grouping, bounded pages over replayable
  cursors, one-time scoped lane retries, and invalidation on
  account/settings/principal change. The session keeps the sort it started
  with (`UNIFIED_SORTS`: Newest plus the popular periods Hitomi and nHentai
  both offer); a lane whose Doujin Provider does not offer it is skipped, and
  a continuation naming another sort is stale. Under **Newest** a page is a
  merge of the lane heads by upload date (equal dates take turns), each lane
  keeping its Doujin Provider's order. A card without a date takes its
  estimate, else the date of the card before it; undated cards at the start of
  a chunk take the first date after them, and a chunk without any date takes
  turns with the other lanes. A lane that runs dry is fetched again before anything
  newer can be placed, so a page may end short once the extra-chunk budget is
  spent, and the first page is not streamed: the listener only hears each lane settle.
  Under a **Popular** sort pages round-robin across the lanes, and a new query
  can stream NDJSON events so each Doujin Provider's cards appear as it
  answers. On that streamed first page Hitomi is asked for one 12-item
  hydration wave per chunk. Under either sort any lane slower than the
  12-second lane deadline is reported unavailable and retryable while the
  others settle, unless it has checked part of a phrase chunk (below).
- `services/unifiedQuery.ts` parses the shared query syntax once and compiles it
  per Doujin Provider. A lane runs only if its Doujin Provider can represent
  the query without widening it, and is `unsupported-query` otherwise. The one
  exception is `female:`/`male:` on nHentai, whose tags have no gender: they
  search the plain tag, and the lane carries a `note`, sent as the `message` of
  a status that ran. Hitomi files a tag under three lists, so `tag:` compiles
  to an OR group over them (an exclusion to three exclusions). Hitomi reads a
  bare `or` as an operator and indexes no punctuation around a word, so both
  are dropped there; a query left without words is unsupported.
- Phrases on Hitomi: its index has none, but it also lists a punctuated word by
  its parts, so a phrase's words find every gallery that contains it. The lane
  searches them and `services/unifiedPhrases.ts` checks the results' uncut
  titles, tags and names (`searchText`). A chunk checks up to 100 candidates,
  25 at a time, and stops at a full page; its continuation is the first
  candidate not checked. One that reaches the lane deadline returns what it
  has, and its lane is not fetched again for that page. Under **Newest** such a
  lane stops holding the other lanes back once the page's extra chunks are
  spent, so its later matches can follow older cards. It offers no watch query,
  because a watch would run without the check.
- Upload date estimates: nHentai's search results have no date, so its lane
  would otherwise never merge by date. A Doujin Provider can offer
  `estimateUploadTimes()`; under Newest the search asks it for a chunk's
  undated galleries, within 7 seconds and the lane deadline, and carries on
  without estimates when it fails. nHentai's gallery IDs follow upload order,
  so its adapter reads dates off between known galleries. It remembers the
  date of every gallery detail it fetches and looks up a chunk's first and
  last gallery unless a known one is close to that end: at most two detail
  requests per chunk, through the shared throttle and never retried. An
  estimate only orders cards. It is not in the response, and Following,
  recommendations and Better Edition Search don't ask for one.
- Grouping: a gallery joins the first card, in delivery order, on which every
  gallery is the same work (`sameWork()`): a shared core title, a shared
  credit (any artist or circle), and the same known language, page count,
  censorship edition and colour marking. Copies that name different
  translators, or different chapters or parts, stay apart. A copy that names
  no translator can join either, and checking the whole card keeps it from
  bridging them. A gallery without a credit, language or page count stands
  alone.
- Late details: nHentai lists tag ids only, and looking up unknown ones can
  take several paced requests. With `deferMetadata`, its `searchPage` returns
  such results at once, marked `detailsPending` and without artists or tags,
  and `searchDetails` completes them. A single-source search asks for them
  with `POST /doujin/search/details`. A streamed All sources page sends them
  as `details` events, before or after its `page` event, and the stream stays
  open until they are in. A pending card can't be matched, so it stands
  alone; once completed it joins the card it matches, and its own entry is
  reported in `removed`. The web keeps pending cards out of library checks and
  doesn't keep a page for Back until its details are in. Callers that don't
  ask for this (Following, Better Edition Search, unstreamed searches) still
  wait for complete results.
- `services/unifiedTitle.ts` reads titles for comparison only. `coreTitle()`
  is the one definition of a work's own name without the labels sources wrap
  around it; library checks and search grouping both use it.
  `readWorkTitles()` gives grouping its title keys: the title, the alternate
  title and each side of a `Japanese | English` one, without event, credit,
  parody, language, digital and translator labels. A translator is a trailing
  square-bracketed label of no recognised kind, and is compared separately,
  like colour. Labels for a chapter, a part, a rewrite and the like stay in the
  key.
  `censorshipEdition()` reads the censorship edition from title labels and
  source tags; it keeps unmarked, censored and uncensored/decensored editions
  in separate groups, and contradictory labels never join either. The module
  is also the one definition of an **Edition Label** (`editionLabels()`,
  matched on the NFKC form but returned as written) and builds the Edition-Labelled provider title written to Kavita
  (`labelProviderTitle()`, from the current title's label or, without one, the
  series' censorship tags).
- `services/unifiedSuggestions.ts` merges Doujin Provider autocomplete into
  deduplicated shared filters. A `mixed:` or `other:` tag is offered as `tag:`,
  a `tag:` lookup asks Hitomi for all three of its lists, and a filter the
  shared parser would refuse is left out. Every source is asked at once under one shared
  2-second deadline, passed to each as its `waitBudgetMs`: a throttled source
  that could not start within it skips at once (`SuggestionsSkipped`) instead
  of queueing. The first real answer, even an empty one, opens a 350ms grace
  window for the others (never past 800ms after the lookup started); skipped,
  failed and late sources contribute nothing, and lanes cut off keep running
  to warm their caches until the deadline aborts them. Both search bars use
  `GallerySearchInput` for keyboard selection, caret-aware insertion, and
  cancellation of stale lookups.

## Downloads, duplicates and better editions

- `downloader/engine.ts` owns queue transitions and durable retry deadlines.
  Request retries and image transfer live in `requests.ts` and `transfer.ts`.
  The coarse `status` remains compatible with older clients; `state`,
  `errorCode`, `retryAt` and `phase` expose the precise lifecycle. `state.type`
  is the **Download Phase**: `contracts/downloads.ts` derives it once
  (`downloadState`) and owns the rules every reader shares: the actions allowed
  in each phase (`downloadActions`, which the per-download action routes
  enforce; the engine's own pause and cancel stay broader so merges, pause-all
  and shutdown can stop a packing download), Settle (`isSettled`,
  `movesOnItsOwn`) and real failures (`downloadNeedsAttention`). The web shows
  each phase with one label, icon and colour from `web/src/lib/downloadPhase.tsx`
  and never reads `status` or `phase` itself. `attempt` and
  `revision` order polling and SSE snapshots. Download origin is frozen at
  enqueue time.
- `downloader/comicinfo.ts` writes `AgeRating` when packing a new CBZ or
  image folder. Hitomi and nHentai downloads default to **Adults Only 18+**.
  The E-Hentai adapter sets `DoujinGallery.isAdult` from the gallery page,
  leaving Non-H and uncategorized downloads unrated. Later field edits,
  title changes and merges preserve the stored value without deriving a
  rating for older files.
- Download thumbnails: once a task is marked completed, the engine fetches the
  gallery's own cover (`coverUrl`, as search results show it) through
  `fetchCover`, without awaiting it, so a thumbnail never delays or fails its
  download or holds a download slot. `downloader/thumbnails.ts` bounds the
  fetch with a 30 s timeout and stores only safe raster images up to 1 MB in
  `download_thumbnails` (content type and bytes per download id). Rows have a
  foreign key to `download_queue` with `ON DELETE CASCADE`, so every removal
  path (remove from history, clear completed and the rest) drops them with
  no extra code; schema bootstrap emits declared foreign keys for this. The
  download cover endpoint (`GET /downloads/:id/cover`) serves the stored
  thumbnail with an ETag of its bytes, and otherwise falls back to the
  archive's or folder's first page, which covers older downloads (no
  backfill) and failed fetches. While a recently completed download's
  thumbnail may still arrive, that fallback is sent `no-cache`, so the
  browser revalidates and picks up the thumbnail's different ETag.
- `services/galleryDuplicates.ts` compares galleries with owned downloads and
  local CBZ ComicInfo (title, artist, language, page count, source links and
  filename IDs). These are metadata matches, never image comparisons. Archive
  identities are cached per file stamp and pruned when archives disappear.
  SQLite also retains stamps for untagged archives across restarts. Interactive
  checks share disk probes for ten seconds. Archive writes, moves and deletes
  invalidate affected paths immediately, so only external changes can take
  that long to appear. Better Edition lists have a separate 60-second cache.
- Discover and download review share `duplicateReasons()`. A normalized title
  and artist match allows a page gap of at most two pages and 10% of the
  shorter copy. An exact page count allows either a looser title match or an
  artist matching a circle or bracketed credit. Different known languages
  rule out a metadata match. Re-uploads on the same provider are compared to
  owned gallery records when both lengths are known. Only provider identity
  confirms ownership.
- Duplicate checks keep the owned-gallery set (`owned_galleries`) and the
  downloaded galleries' tag profiles (title, artists and language from
  `gallery_tags`) in memory, loaded on first use. Both tables have one writer,
  `persistGalleryTags` in `services/recommendations.ts` (behind both
  `recordGalleryTags` and the tag backfill), which updates the
  in-memory copies through `noteGalleryTagsRecorded()` after its writes commit.
  Profiles keep the table's row order, so matches are reported in the same
  order as a fresh read. The copies belong to the open database handle: a
  reopen (`closeDb()`, then the next `getDb()`) drops them, so tests and
  legacy-database migration start clean. Any other write to these tables must
  go through that writer or a reopen. A profile also takes the edition kept in
  `gallery_editions`, whose one writer, `noteFullTagList()`, refreshes it the
  same way. Download tasks (completed and unsettled
  rows) are indexed in memory by `downloader/duplicateTasks.ts`, loaded on
  first use: its `trackTopic()` triggers report each written row id, and the
  next check rereads only those rows (a check inside a transaction reads them
  all fresh). Rule: a check's results are identical to a check that reads
  everything fresh. The owned set and tag profiles predate `trackTopic()` and
  stay hand-maintained on purpose: a recorded download updates one key and one
  profile in place, where a trigger-driven reload would re-read both tables
  after every download. Recommendation eligibility shares the same held owned
  set (`ownedGalleryKeys()`) under the same rule.
- Recommendations use a looser rule, `isOwnedWork()` behind
  `findOwnedWorkKeys()`: any language, any censorship edition and a few pages
  more or less are the same work, and a circle credited as the artist matches. A
  wrong match there costs one suggestion, so never use it to warn about or block
  a download. When the user chooses **Already have it**, they can link the
  gallery `(source, gallery_id)` to a local `.cbz` path in `owned_archive_links`
  (`linkGalleryToArchive()`), tracked via `trackTopic()` and checked on disk in
  `buildChecker()` and `findOwnedWorkKeys()` so search marks it **In library**
  without modifying the archive. Undoing the dismissal removes the link too.
  When hidden without linking, `closestOwnedCopy()` names the nearest work by
  the same artist, which shows what the rule misses.
- Better editions are part of the same check. `betterEditionReasons()` reports an
  incoming gallery as an uncensored/decensored edition of an owned copy that is
  censored or not marked either way: same work with censorship labels removed,
  same artist and language, and a page count within two pages or 10%. Such a
  match carries `betterEdition: true`; it is compared even on the same source
  (decensored uploads are separate galleries there), and still asks for review
  before download. Library archives read the edition from ComicInfo `Tags` as well as
  titles. Owned copies are indexed and looked up by their titles both as written
  and without **Edition Labels** (`indexTitleKeys()`), so every copy a rule
  accepts is reached, "Title - Decensored Version" and "Title (Decensored)"
  alike. The rules alone decide which of the copies reached count, so duplicate
  warnings still compare the titles as written. Better Edition Search and
  Following turn a search result into what the check reads with
  `searchResultIdentity()`, which keeps its alternate title and circles, as the
  Discover badge does.
- Better Edition verdicts, including the one that a work is already owned
  uncensored, also accept two titles that share a whole part, since one source
  may write "A | B" where another has only "A" or "B" (`shareTitlePart()` in
  `unifiedTitle.ts`). Bracketed labels are removed, and the title is split at
  `|` or at a spaced `-`, `–`, `—`, `~` or `:`. The shared part needs at least
  six letters or digits and must name a work, not only a part, a release or the
  artist. When each title also has a part of its own, the shared part must be a
  whole side of a `|`, which stands between two names of one work: "A | B"
  matches "A | C", but "A - B" and "A - C" may be two stories of a series and
  stay apart. Both titles must hold the same numbers in the same order and name the
  same parts: a chapter, volume, sequel, extra or arc ("Yuki Hen") on one side
  only keeps them apart. A part that only an alternate title names counts too.
  Labels that say nothing about the part, such as "(C97)", are not compared,
  and an archive's file name is not read as a title here. The parts are lookup
  keys as well, but `duplicateReasons()` and `isOwnedWork()` never compare
  them, so duplicate warnings and recommendations keep their own rules.
- `findBetterEditions()` calls a gallery a Better Edition
  only when every library match is an earlier edition and no owned copy is already an
  uncensored edition of the work. The second condition uses the Better
  Edition's wider page tolerance even if the gap is too large for duplicate
  review. It reports every Owned Copy the gallery
  improves on (`ownedCopies`: title, plus the archive path when the copy has
  one), with the first repeated at the top level. A gallery downloaded through
  H-Tosho matches both as its archive and as its gallery record; it is
  reported once, as the archive. Following checks record the first owned copy
  on new finds (`watched_search_new.better_edition_json`) for the feed, Home
  and Discord. Nothing is replaced or deleted automatically.
- Cut-off editions: a Hitomi or nHentai download once kept only its first 40
  tags (`GALLERY_TAG_LIMIT`), so a later one stating its edition was lost.
  `services/cutOffEditions.ts` restores it in the background: the first pass is
  two minutes after startup, the next ten minutes after each one ends.
  - Which copies: `cutOffGallery()` in `services/statedEditions.ts` decides for
    an archive when it is read, and its identity keeps the answer as
    `cutOffFrom` (a gallery key, or null). The archive states no edition, and
    its links, file name or completed download name a Hitomi or nHentai gallery.
    It holds at least 40 tags, or exactly the tags of a record that does, since
    ComicInfo lists a tag once where Hitomi has it for both `female` and
    `male`. Without a link it must also hold the recorded tags, when there is a
    record, because another archive may have taken its place. With a link, once
    its gallery is known to state an edition, its tags no longer matter, so
    editing them doesn't lose it. Archives scanned
    before `cutOffFrom` existed are opened by the passes, at most 200 each, so
    the change stamp keeps its version and image fingerprints stay valid. A
    `gallery_tags` row with 40 tags counts too, unless an archive of the gallery
    states an edition.
  - Asking: `getGalleryTags()` lists every tag of a gallery with one request.
    A pass asks each source for at most 25 galleries, one at a time and five
    seconds apart, and nHentai's go through its throttle. nHentai's page checks
    and these share one slot. A failure ends the
    source's part of the pass, and that gallery waits an hour, doubling up to
    a week (`lib/backoff.ts`, also behind the tag backfill). The tag backfill
    doesn't fit here: it runs only when recommendations are generated, and only
    for downloads without a `gallery_tags` row.
  - Answers go to `gallery_editions` (migration 51), one row per gallery, with
    a NULL edition when it states none, or both, or is gone. A gallery with a
    row is never asked for again. `noteFullTagList()` gives a stated edition to
    each copy that states none itself: archives by `cutOffFrom`, stored gallery
    identities, and the held tag profiles, which join the table. An archive read
    again looks its gallery up by what it holds then, so a replaced archive
    never keeps the old one's edition. `persistGalleryTags` notes a
    gallery with 40 tags or more the same way, so new downloads aren't asked
    about.
  - Archives, ComicInfo, Kavita and `gallery_tags` are never written, so
    recommendations read the same tags as before.
- `services/betterEditionSearch.ts` is the **Better Edition Search** module
  ([ADR 0001](adr/0001-better-edition-search-queries-by-artist.md),
  [ADR 0002](adr/0002-better-edition-search-compares-images.md)). It owns
  candidate selection, grouping by artist, querying, the memory of what was
  searched and the stored finds; the job executor, the routes and the tests
  reach it only through its exported functions:
  `runBetterEditionSearch({ scope, searchEverythingAgain, log, checkCancelled, signal, onProgress })`,
  `seriesScope()`, `libraryScope()`, `listBetterEditionFinds()`,
  `listBetterEditionFindsPage({ offset, limit })`,
  `countWaitingBetterEditionFinds()` and `pruneBetterEditionSearch()`.
  Between calls it keeps only the brief cache of the finds lists
  (`services/betterEditionFindsCache.ts`, described under Listing rules).
  The module exports the cache's lifetime (`betterEditionFindsCache`); the
  writers outside it that clear the cache (`downloader/engine.ts`,
  `services/galleryDuplicates.ts`) import `invalidateBetterEditionFinds()`
  from `betterEditionFindsCache.ts` itself, which depends on nothing of the
  search, so no import cycle runs through the module.
  - Task: `find-better-editions` names one series (`{ seriesId }`) or 1 to 200
    Kavita libraries (`{ libraryIds }`, `BETTER_EDITION_LIBRARY_LIMIT`), never
    both, shown as **Find better editions**, with an optional
    `searchEverythingAgain` flag. The executor picks `seriesScope()` or
    `libraryScope()` from the command. One Task covers every library it
    names. It is read-only and cancellable. `jobs/queue.ts` refuses to enqueue
    one while another is queued or running, whichever way it is started. A
    cancelled or failed Task records no result; its finds and its memory are
    kept because they are written as each query completes. It sends no Discord
    message in any outcome: the module never calls `notify()`.
  - Scope: a `BetterEditionSearchScope` resolves its own archives when the
    search starts (`resolve(log)`) and says whether a search over it honours
    the memory (`honoursMemory`). Both scopes read from Kavita themselves,
    fail with a plain reason when Kavita does not answer, and hand the library
    folders to `rememberDuplicateLibraryRoots()` so the scan covers them.
    - `seriesScope(seriesId)`: the series' own archives, from
      `listOwnSeriesArchives()`. It ignores the memory.
    - `libraryScope(libraryIds)`: every archive that belongs to one of the
      named libraries. It honours the memory. The folders are the ones Kavita
      reports when the search starts, translated by the library path mappings.
      `owningLibraryMatcher()` in `kavita/libraryPaths.ts` resolves each
      library folder once and names the library an archive belongs to: the one
      with the innermost folder that contains it. Archives are placed folder by
      folder, and where a folder really lies is found out once
      (`realpathMemo()` in `lib/paths.ts`), so a search over thousands of
      archives does not resolve each archive's path on its own.
      (`libraryPathMatcher()`, behind
      `libraryContainingPath()`, names the first library that contains a path
      and is what download discovery uses). Every library Kavita has is given
      to it, and an archive is in scope when the library it belongs to is
      named, so an unticked library whose folder lies inside a ticked
      library's folder stays out of the search. An archive outside every
      library folder (the download directory, for one) is in no library and is
      never in scope. A named library that Kavita no longer has is left out
      and the Task log says so; when none is left the search fails with a
      plain reason. Because scope is decided per archive and the queries are
      grouped by artist afterwards, an artist with copies in several libraries
      is searched once.
  - Owned Copies: `snapshotLibrary()` in `services/galleryDuplicates.ts`
    runs the duplicate-library scan within its usual 5-minute cache (the Task
    does not force a rescan) once per search and returns a `LibrarySnapshot`:
    the stored copies that have an archive, the archives the scan left out
    for lack of title or artist metadata, and the one Better Edition checker
    every lane of the search uses. The checker keeps its own copy of
    ownership and its own record of which archives are on disk: each archive
    is looked up once per search, asynchronously and within the server's
    limit on storage lookups (`asyncDiskLookup()`, under Listing rules). A copy in scope is eligible when `galleryEdition()` reads it as
    censored or unmarked and it has a title and an artist. Copies marked
    uncensored or with contradictory labels are skipped silently; copies
    without a title or an artist are counted.
  - Queries: one per artist and language on each Doujin Provider, worded by
    that descriptor's `uncensoredArtistQuery()`. Artists and languages are
    grouped with the keys the Better Edition check compares (`artistKey()`,
    `languageKey()`); a copy with no known language counts as the provider's
    `defaultLanguage`. The language key is the language's lowercase English
    name, which is also what the query asks the provider for, so
    `languageKey()` knows the ISO codes of the languages the providers name
    and reads a code with a region or script ("en-US", "zh_Hant") as its
    language. Each query is one call to the adapter's `searchPage`
    for the first 100 results (`BETTER_EDITION_RESULT_LIMIT`), so the
    adapter's banned tags and gallery-type exclusions apply. A `total` above
    100 names the artist in the summary. The search sets the paged search's
    `requireMetadata` option (`DoujinSearchPageOptions` in
    `downloader/types.ts`): the adapter then fails the search when it could
    not ask the Doujin Provider for a result's metadata, where it otherwise
    returns the result without its artists and tags (E-Hentai, nHentai) or
    leaves it out (Hitomi). A result read that way could never be a find, so
    its query has not covered its copies. No other caller sets the option;
    E-Hentai keeps the walks of searches that set it apart from the others
    in its paged-search cache.
  - Lanes: every Doujin Provider (`DOUJIN_SOURCES`) has a lane. The lanes
    run side by side and each sends its queries in planned order, at the pace
    its adapter keeps. Hitomi has up to three queries waiting for an answer at
    once (`QUERIES_AT_ONCE`), and so has nHentai: it limits searches and
    artist listings apart, so its adapter answers a query from the artist's
    listing when that is free sooner (`uncensoredArtistRows()`), and sends the
    search when the listing doesn't settle it: an artist it can't find by name
    or with more than 200 galleries. Tag lookups that wait for their turn are
    sent as one. More at once would keep a search the user starts waiting
    behind them. E-Hentai paces every request alike, so its lane sends one
    search at a time, which covers as many artists as fit (next point).
    Whichever query is answered, the lane
    sends its next one, so a slow query holds up no other. Answers may arrive
    in any order, but a lane accepts them in planned order: only an accepted
    query is stored, remembered, reported in the progress and counted toward
    the failures in a row, so a query answered past the point where the lane
    stopped is sent again by the next search. A lane sends nothing past a
    query that its answers already show it will stop at (a lasting refusal,
    or the last of three failed queries in a row), however long an earlier
    query takes to answer. Cancellation is checked before every query, the
    Task's abort signal goes to `searchPage`, and a lane ends only once every
    query it sent has been answered.
  - Joint searches: where the adapter has `uncensoredArtistsQueries()`, today
    E-Hentai's, a lane's queries are ordered by language and one search
    (`jointSearch()`) covers as many of the next ones as fit, for up to 200
    results per query. The results are told apart by their artists; one
    credited to none of those asked for goes to each. Every artist's query is
    then accepted, stored and remembered by itself. When the search fails, or
    finds more than 200, its artists are asked about one by one before
    anything else is sent, so a failure still counts for one artist and three
    in a row still stop the lane. A refusal that lasts stops it at once.
  - E-Hentai: its lane is started only while an E-Hentai account is saved
    (`isAccountConfigured()`, read once when the search starts; which Doujin
    Providers need the account is `watchNeedsAccount()` in
    `contracts/watchRules.ts`, the rule watches go by), and searches
    the site that account selects, E-Hentai or ExHentai. Without an account
    its plan is skipped with that reason (`skipReason()`), so no query is
    sent, its progress reads as `skipped`, and the summary lists it under
    `skipped`; that is information, not a warning. Its queries
    go through the shared request gate (`downloader/ehentaiGate.ts`) like
    every other E-Hentai request, and the search adds no cap or pacing of its
    own: a query costs one list request per 50 results and one metadata
    request per 25, each at least 3 seconds after the previous one of its
    kind, and downloads, searches and Following checks take their turns at
    the same gate while it runs. A wait on the gate ends when the Task is
    cancelled. A find keeps the gallery's own link (`url`), which names the
    site it was found on; a download started from its card sends that link,
    so an ExHentai find still resolves against ExHentai after the account
    switches to E-Hentai. The gallery ID is the same on both sites, so the
    memory and the stored finds treat them as one Doujin Provider.
  - Failures: one Doujin Provider's trouble does not lose the search. A query
    that throws is a failed query: it is logged as a warning, nothing is
    stored for it, and the lane goes on to its next query. After three failed
    queries in a row (`BETTER_EDITION_FAILURES_TO_STOP`; a completed query
    starts the count again) the lane stops, and the other lanes finish.
    A query whose results could not all be read with their metadata throws
    too (`requireMetadata`, above), so it is a failed query like any other.
    A refusal that lasts stops the lane on that query, without waiting for
    three: E-Hentai reporting an exhausted quota, a temporary ban, too many
    requests or a refused account (`EHENTAI_REFUSALS`, by the kind of the
    adapter's `EhentaiUpstreamError`), on the list request or on the metadata
    request. An E-Hentai outage or unreadable page is an ordinary failed
    query.
    `stopReasonAfter()` is the one place that decides whether a failed query
    stops its lane and gives the plain reason. Every reason a lane stops or
    is skipped for is worded in `contracts/betterEditionSearch.ts`
    (`LANE_STOP_REASONS`, `LANE_SKIP_REASONS`), beside the sentences of the
    summary; the Task's result and progress keep the words themselves. A stopped lane reports
    `stopped: { reason, artistsLeft }`, where `artistsLeft` counts its artists
    with no completed query. The next search sends those queries again. A
    query that fails because the Task was cancelled is not a failed query: the
    Task settles as cancelled. Only a fault that is not a Doujin Provider's
    (Kavita unreachable, a storage error) fails the Task; the other lanes then
    stop before their next query.
  - Progress: the search reports how far every lane is through `onProgress`,
    as a `BetterEditionSearchProgress`
    (`contracts/betterEditionSearchProgress.ts`): one entry per lane with its
    state (`searching`, `done`, `stopped` or `skipped`), `artistsDone`,
    `artistsTotal` and, for a stopped or skipped lane, the `reason`, plus the
    count of new finds so far. Each report is the whole picture. The first is
    made once the lanes are planned and before any query, so every lane has its
    total from the start; a lane then reports when it is through an artist
    (every query for that artist was sent, completed or failed), when it stops
    and when it finishes. A lane with no query to send is `skipped` with the
    reason from its `LanePlan.skipped` (no copies to search for, or every
    artist searched in the last 30 days) and never appears as zero progress.
    E-Hentai without a saved account sets the same field, and a lane that
    E-Hentai refuses is `stopped` with the reason its summary gives. The
    executor keeps each report on the Task: `jobQueue.setProgressWithDetail()`
    writes the Task's own progress pair, the sum over the lanes
    (`totalBetterEditionProgress()`), and the report in its stored state
    (`jobs.state_json`, key `progressDetail`) in one transaction, so a reader
    never sees the counts of one report beside the lanes of another. Every
    read of the Task returns the report as `Job.progressDetail`, an opaque
    value to the queue.
    Unlike a result, the last report stays with a Task that is cancelled or
    fails, which is where the count of new finds of such a search comes from.
    The lanes of a search that ended early stay as last reported, so one that
    was still `searching` did not finish. A search that fails before its lanes
    are planned has no progress.
  - Memory: `better_edition_searched` (migration 26; migration 29 indexes it
    by server address and time, and by archive path; migration 46 adds
    `rule_version`) holds one row per Owned
    Copy, Doujin Provider and artist, scoped to the Kavita server address
    (`connection_key`): when a completed query last covered the copy
    (`searched_at`, epoch milliseconds) and the metadata the copy had then.
    A copy is its archive path together with the title, artists and language
    the scan read; editing any of them makes it new again. A query for an
    artist, language and provider is skipped when every in-scope eligible copy
    it would cover has a matching row from the last 30 days
    (`BETTER_EDITION_MEMORY_DAYS`), and sent otherwise. A completed query
    records every in-scope copy it covered, in one transaction, as soon as its
    finds are stored, also when it reached the 100-result limit; a query that
    failed, was interrupted or got no answer to any image it asked for records
    nothing, so the next search sends it again. The artist is part of the row so that a search that stopped between
    two artists of one copy continues with the second. The memory is read
    once, when the search starts. `searchEverythingAgain` ignores it, and so
    does a scope with `honoursMemory: false` (a series search); both still
    record what they cover. E-Hentai and ExHentai are one provider to the
    memory. `pruneBetterEditionSearch()` deletes the rows of copies that no
    longer exist: archives the duplicate-library scan no longer holds
    (`scannedArchivePaths()` in `services/galleryDuplicates.ts`; the scan
    drops an archive once it is gone from every folder it could list).
    Each row also carries the version of the matching rule its query was
    checked with (`rule_version`). A row from another version, or from before
    versions were kept (NULL), doesn't count, so the first library search after
    an update that improves matching covers every copy once more, without
    **Search everything again**. The finds and their dismissals don't depend on
    the version. **Raise `MATCHING_RULE_VERSION`** in
    `services/betterEditionSearch.ts` by one, with no migration, whenever a
    release changes what counts as a find, so that a search could list
    something it left out before. That covers the Better Edition check
    (`betterEditionReasons()`, the title, part, artist, language and edition
    helpers it compares with, the page tolerance), what the check is given
    (`searchResultIdentity()`, the metadata an adapter returns) and image
    comparison. One rise per release is enough, however many changes it holds.
    Leave it alone for changes to the wording of queries, pacing, progress or
    how finds are listed: a rise makes the next search of every library a full
    one, of several minutes for a few hundred artists.
  - Images: `services/imageComparison.ts` owns comparing images, and the
    search knows nothing of hashes. `openImageComparison(stampOf, signal)` loads `sharp`
    once the search starts and returns one search's `ImageComparison`, whose
    `compare(gallery, copies, requests)` gives an `ImageVerdict` per archive: what
    the covers said and, where they were needed, what the inside pages said.
    For a copy whose title matches (`titlesMatch`) those are needed when the
    covers don't match; for any other, only when they do. Each is
    `same`, `different`, `unclear` (read, but it doesn't tell), `unread` (could
    not be fetched or read) or `not-offered` (the Doujin Provider lists none).
    `matchAfter()` turns a verdict into what a find says. `commitQuery()` asks
    for the verdicts of a query's results (`compareResults()`) before it
    commits anything: of its finds, against the archives in scope that each
    improves on, and of the results below. Four modules do the work:
    - `services/comparedImages.ts` fetches a gallery's images and reads an
      archive's, each only when asked for and not known from an earlier search,
      and tried twice. A gallery's come through `fetchCover()`, so the media
      proxy's hosts, redirect checks and size cap apply, at most four at once
      per Doujin Provider. An image that is in the cover cache is taken from
      it, but none is added (`keep: false`): its fingerprint is kept, so it
      isn't asked for again, and a search's thumbnails would push the covers
      that pages show out of a cache of 500. The
      cover's address is the listed one, or the smaller one the adapter's
      optional `smallCoverUrl()` gives. The pages' come from the adapter's
      optional `getSmallPages(galleryId, signal)`, one request that also gives
      page sizes where the source states them. Hitomi has both
      (`webpsmallsmalltn` thumbnails). nHentai has only the latter: a gallery's
      details list a thumbnail and a size for every page, and cost a request in
      its throttle, so they are asked for only once a page check needs them.
      Their addresses are used exactly as listed, because nHentai bans clients
      that guess them. A Doujin Provider without
      `getSmallPages()` is asked for no page: E-Hentai's count against the
      account's image quota. An archive's cover is read with
      `readCoverImage()` and its sampled pages with `withPageImages()`, each
      once per search, two archives at a time, and only once the gallery's side
      is known. An adapter whose image server refuses too many requests gives an
      `imageLimit`, which each image compared waits for. nHentai's is a class of
      the adapter's own throttle (`nhentaiRateLimits.intervalMs.image`, about
      two a second), and after an HTTP 429 (`rate-limited` from `fetchCover()`)
      no image is asked for there for 15 minutes (`imagePauseMs`). Covers and
      previews a page shows don't wait for it. nHentai's gallery details are
      asked for one at a time, so a gallery the user opens waits behind at most
      one, and after a 429 for the same 15 minutes `getSmallPages()` rejects without
      asking. Tag checks for cut-off editions go by that pause too but never
      start it. Browsing and downloads ignore it.
    - `services/imageFingerprint.ts` decodes an image, reduces it to its hashes
      and holds the hash thresholds. It accepts JPEG, PNG, WebP, AVIF and GIF
      by their bytes, whatever they are called, so SVG never reaches the
      decoder. One image is decoded at a time, on one thread, and none above
      60 megapixels, or 25 for AVIF, which keeps a decode under about 450 MB.
      **Raise `FINGERPRINT_VERSION`** by one, with no migration, whenever the
      same file would give another fingerprint. A new field needs no rise: a kept
      fingerprint without it isn't used, so its image is looked at again.
    - `services/storedFingerprints.ts` keeps fingerprints between searches in
      `image_fingerprints` (migration 47), for any Kavita server: one row per
      gallery, by Doujin Provider and gallery ID, or per archive, by path and
      the library scan's change stamp (`stamp` of the scanned copy). A row
      holds the page count and, for the cover and each page looked at, the two
      hashes, whether it is nearly blank and the image's size, and the typical size
      of its pages, for a gallery once its page list stated sizes and for an
      archive once a search asked for it (`page_width` and `page_height`, migration 48); never an image or its
      address. So a
      gallery whose cover or pages change under the same ID keeps its old
      fingerprints, unless a page that isn't known yet is asked for and the
      gallery then lists another number of pages: all its pages are forgotten.
      A row with another stamp or `FINGERPRINT_VERSION` isn't used and is
      replaced. An image that could not be had isn't stored, so the next search
      tries it again, and only it. Rows asked for in one turn are read
      together, and what a query's comparisons learnt is written in one
      transaction when they end, also when the search is cancelled. A row that
      can't be written is a warning in the server's log and costs the search
      nothing.
    - `services/pageSampling.ts` holds which pages are looked at and what they
      add up to. Six pages of the Owned Copy, at 10, 25, 40, 55, 70 and 85% of
      its length, are each looked for near the same position in the gallery,
      nearest first, as many pages away as the two lengths differ by and one
      more. A gallery more than 30% longer than the copy (`compareLengths()`) is searched
      whole, up to its first 120 pages. Nearly blank pages are skipped, and so is a page that wasn't found
      while one it could have been failed to load. At least half found is
      `same`, at most one in six is `different`, and anything else, or fewer
      than three usable pages, is `unclear`.

    The thresholds, their measurements and why the last resize step isn't
    sharp's are in ADR 0002. Images never overrule a title match, except to
    show that the work is already owned uncensored.

    They were measured on Hitomi, and tested unchanged on nHentai on 2026-12-24,
    before it was compared by pages or found by cover: covers match within 8 of
    64 bits, pages within 10 of 64 and 70 of 256. The sample was 7 random pages
    of nHentai's uncensored English results (175 galleries) and the newest 100
    English galleries, or all there were, of each of 30 of their artists (1,257
    in all), without galleries tagged as depicting minors. Every uncensored
    gallery was compared with the artist's other ones, which stood in for Owned
    Copies, by the search's own code and on the images it would use. The pages
    decided whether a match was right; nobody checked by eye.
    - Titles: the rule accepted 101 pairs, and the pages of 87 were compared. 84
      were confirmed, 1 looked different and 2 were unclear. The other 14 were not
      reached.
    - Covers: 27 pairs with other titles, from 13 artists, had a matching cover
      and page counts the search accepts. The pages confirmed 19, 4 looked different
      and 4 unclear, so the cover alone isn't enough and only the 19 would be
      finds. Each of them shared at least three pages. They raised the copies
      with a confirmed Better Edition from 63 to 80.
    - Unrelated images: none of 942,985 random pairs of covers by different
      artists matched, and none of 902,237 pairs of pages.
    - Full size against small: 26 covers and 26 inside pages, as an archive holds
      them, all matched nHentai's small versions, by at most 2 of 64 and 7 of
      256 bits.
    - Limits: about 200 thumbnails in a few seconds were refused with HTTP 429,
      and connections after that too, for less than 13 minutes. 964 in a row at
      1.8 a second were not.
      To test another Doujin Provider, repeat this within its request limits.

    `services/coverMatches.ts` holds the rule for finds whose title differs.
    `mayMatchByCover()` picks the pairs from metadata alone, before any image is
    asked for: a gallery marked uncensored, an artist in common, no different
    language, and at most 30% more or fewer pages than the copy, or a longer gallery
    where the adapter has `getSmallPages()`. Unknown page counts rule a pair
    out. `matchesByCover()` then accepts a matching cover with matching pages,
    or with pages that are `not-offered`; pages that are `unread` don't count.
    The rule applies to the Doujin Providers whose descriptor declares the
    `foundByCover` capability, today all three: turn it on for another once the
    thresholds were tested on it. The copies compared
    are those the query covers. A result that would be a find is then compared
    with the same artist's uncensored copies in every library
    (`uncensoredCopies()`), and a match there means the work is already owned,
    so it is no find. Where the adapter has `getSmallPages()`, that includes
    copies more than 30% longer or shorter. In a much longer copy
    (`muchLonger`) most pages aren't the gallery's, so the gallery's six sampled
    pages are looked for among the archive's first 120 instead
    (`CopyImages.withPages()`, which opens the archive only for a page no
    search has read). One stored by an earlier search then keeps those copies'
    archive paths in its row (`owned_uncensored_json`, migration 50), which
    takes it off the lists. The Better Edition check gives the same answer from
    titles first: a result it reports as `held` is not compared at all.
    When `sharp` can't load, the search runs on metadata alone, logs why
    and sets `imagesNotCompared` in its summary, which is not a warning.
    Following checks and Discover badges never compare images.

    An image that fails never fails its query, so it neither counts towards
    stopping a lane nor sets `failed`. `commitQuery()` counts in two ways.
    `isNotCompared()` says whether a failed image kept a verdict from settling,
    and the gallery then counts once towards the summary's
    `galleriesNotCompared`; a page that was `not-offered` is no failure.
    `ImageRequests` counts this query's own requests: `answered` ones brought an
    image, `failed` ones none after the second try. An image an earlier search
    kept wasn't asked for, so it counts as neither: an outage is noticed however
    many are known. When some failed and none
    was answered, the query's finds are stored and its copies aren't
    remembered, and the log says so. A query that had nothing to ask for is
    remembered as usual. An image that is damaged, too large to
    compare or gone (HTTP 404 or 410) was answered: it would be the same next time, and must not make the
    query repeat for ever. So was a page list whose gallery is gone or lists no
    pages (`ImagesGoneError`). One that arrives doesn't count, because no image has come yet, and an
    address `fetchCover()` never fetches (`not-allowed`) doesn't count.
    `refused` is set when an image or page list was lost to a rate limit. The
    query's copies aren't remembered then either, whatever else was answered,
    so the finds its images would have given aren't missed for 30 days.

  - Finds: once a query is accepted and its images are compared,
    `commitQuery()` puts its results, with the metadata the search returned,
    through the snapshot's checker
    (`LibrarySnapshot.withBetterEditions()`, the same verdicts as
    `findBetterEditions()`). The archives the check asks about are looked up
    first; the check runs again until it asks about none it has not looked
    up, so an archive that turns up meanwhile (a download that just
    completed) is looked up before any verdict is drawn from it. From that
    check to the commit of the query's finds and memory nothing else runs,
    so lanes never interleave their writes. A result is a find when it is a Better Edition, by that
    check or by its images, and at
    least one Owned Copy it improves on is an archive in scope. Finds live in
    `better_edition_finds` (migration 25, with a partial index for each
    view in display order), one row per gallery and Kavita
    server address (`connection_key`): title, artists, language, page count,
    raw cover URL, the gallery's own link, when it was found, when it was
    dismissed, its typical page size (`page_width` and `page_height`,
    migration 48), and the Owned Copies it improves on. Of the copies the check
    reported, a row names those a search was asked about: the ones in this
    search's scope, the ones an earlier search stored, and galleries on
    record with no archive, which lie in no library. A copy in a library left
    out of every search is therefore never named by a find (`storeFind()`).
    Seeing a stored find again updates the row and keeps `found_at` and
    `dismissed_at`; a later search whose scope holds another copy the gallery
    improves on adds that copy. Each copy carries what the match rests on
    (`match`: `cover`, `pages`, `pages-different` or `title`, worded by
    `EDITION_MATCH_LABELS`), and the card shows the first copy's. None of them
    hides a find or blocks its download. Rows from before images were compared have
    none. A search that couldn't compare a copy, or didn't have it in scope,
    keeps what an earlier search saw; without that the match rests on the
    title. A copy found by its images stays named the same way, until a search
    reads images that say otherwise or its metadata rules it out
    (`matchStands()`). A search cancelled while it compares a query's images stores that
    query's finds without remembering its copies, so the next search compares
    them.
  - Page sizes and page counts: a gallery's typical page size is that of the
    page with the median number of pixels (`typicalPageSize()` in
    `contracts/pageSize.ts`), so it is always a real page's. Hitomi's search
    results carry it as `pageSize`, from the gallery details the search reads
    anyway. nHentai's don't, but its page list does, so an nHentai find has a
    size when its pages were compared (`ImageComparison.listedPageSize()`), by
    this search or by an earlier one whose fingerprints it reuses. No
    find costs a request for its size, and E-Hentai states none. For a copy it is that of the sampled pages. Once a query's
    images are compared, `measureCopies()` asks
    `ImageComparison.copyPageSize()` for the copies in scope of each find whose
    own size is known: from the fingerprints when the pages were compared, and
    otherwise from the pages' headers, without decoding them. It is kept with
    the archive's fingerprints, so an unchanged archive is measured once. No archive is
    opened for a find with no size of its own. Each copy in a find's row carries
    `pageSize` and `pageCount`, the latter from the library scan. A size a
    search didn't learn stays as an earlier one stored it. `compareWithCopy()`
    in `contracts/betterEditionSearch.ts` words the card's comparison with the
    first copy: a value known on one side only is left out, **Lower resolution**
    means less than 70% of the copy's pixels, and **Fewer pages** more than two
    pages missing. Neither decides what counts as a find.
  - Summary: the Task's result is a `BetterEditionSearchSummary`
    (`contracts/betterEditionSearch.ts`): per Doujin Provider, artists
    searched, artists skipped as recently searched (`artistsRecentlySearched`,
    left out when there are none; an artist with a query left in one language
    counts as searched) and artists that reached the limit; new finds; copies
    not searched for lack of metadata. A Doujin Provider that was left out
    is not among the providers: it is listed under `skipped` with the reason,
    a key that is not read as a warning. The same module words it for the Tasks
    page. `galleriesNotCompared` counts the galleries that failed images kept
    from being compared, left out when there are none and absent from earlier
    Tasks; that is information, not a warning. A lane with failed queries also carries `failed`, their count, and a
    lane that stopped carries `stopped`. `failed` is the only key that counts
    as a warning (`contracts/jobAttention.ts`), so the Task completes with
    warnings, and shows under Needs attention, exactly when a query failed; a
    stop always follows a failed query. Both keys are absent from a clean run.
  - Listing rules: which finds are listed is decided when they are read, never
    by changing a row. `listBetterEditionFinds(view)` returns the finds of the
    current Kavita server address in one of two views: `waiting` (the
    default), newest first, or `dismissed`, latest dismissal first. In either
    view it leaves a find out once its gallery is owned (`owned_galleries`) or
    has a completed download, once none of the archives it improves on exist
    any more, and while one of four rules says the work is taken care of:
    - By archive (`archivesTaken()`): each archive it improves on has another
      find that is owned, downloaded, or in the download queue (queued,
      downloading or paused). Titles don't matter, so this covers finds made by
      comparing images. The other find counts whichever view it is in, but only
      on the same Kavita server address. A find that improves on several
      archives stays listed while one of them has no such other find.
    - By title (`heldEditionKeys()` in `services/galleryDuplicates.ts`): another
      copy of its work is held in the same or an uncensored edition. The
      gallery has a library match that is not an earlier edition and is not the
      gallery itself, or an owned uncensored edition of its work. This covers
      editions no search stored as a find. The title is compared along with the
      alternate title the search result gave (`title_alt`, migration 49; NULL
      in earlier rows until a search sees them again). The rule runs no scan,
      so it knows the archives of the last scan and every gallery on record,
      and a copy H-Tosho has not read yet hides nothing.
    - By images (`owned_uncensored_json`): a search saw that an uncensored copy
      shows the same work under another title, and that archive is still on
      disk. The row keeps its dismissal and still hides the copy's other finds
      once the gallery is queued. A later search that can compare the two and
      sees another work clears it.
    - By edition (`isUncensoredArchive()`): an archive it improves on is now
      read as uncensored, because its tags changed or its cut-off edition was
      restored. This covers finds with another title.

    So queueing or downloading one find removes the copy's others, and they
    come back if that download fails or is cancelled. The queued find itself
    stays until its download completes, unless another find of the same archives
    is queued as well: two queued finds hide each other. Of the
    archives, only an Owned Copy with an archive decides whether any exist: it
    exists
    while that file is on disk. One without an archive is a gallery H-Tosho
    downloaded and keeps on record; no search was asked about it and it cannot
    be deleted from a library, so it is named on a find that is listed and
    never keeps a find listed, counted or stored on its own. A listed find
    names the archives that still exist and those gallery records. Archives
    are looked up with `fs.promises.access`, each once per list
    (`asyncDiskLookup()` in `services/galleryDuplicates.ts`), so a slow or
    unmounted share never blocks the event loop. Every lookup of whether an
    archive or library folder is there (or, for the maintenance, holds
    anything), by a list, a search's checker, a duplicate check or the
    maintenance, goes through `lib/storageLookups.ts`, which keeps at most 16
    in flight across the server. The duplicate-library scan, which reads
    folders and archives to index them, keeps its own limits.
    `listBetterEditionFindsPage()` is one page of a view with the view's
    total, and `countWaitingBetterEditionFinds()` (Home's count) is the
    waiting view's total. Both read one computed list per Kavita server
    address and view, kept for 60 seconds (`betterEditionFindsCache.ttlMs`).
    The ownership set and incremental download index exclude acquired finds.
    A search clears the cache once after all its lanes settle if it wrote
    finds, including partial results on cancellation or failure.
    `invalidateBetterEditionFinds()` clears it at once when stored finds are
    pruned, dismissed or restored, a gallery becomes owned, a cut-off edition is restored, the duplicate library is invalidated (every Task
    that changes archives, such as deleting a series, and a change of the
    library folders) or rescanned, and when the Kavita connection changes. The
    download queue has many writers, so a read compares its revision
    (`module:duplicate_tasks`) instead, and works the lists out again when a
    download was queued, failed, completed or removed since. A
    list still being worked out when the cache is cleared is never kept. A
    change made outside H-Tosho, such as an archive deleted by hand, shows
    once the cached list lapses.

  - Dismissal: a find is dismissed while `dismissed_at` on its own row holds a
    time, and waiting while it is NULL. `dismissBetterEditionFinds()` and
    `restoreBetterEditionFinds()` (`services/betterEditionFindDismissal.ts`,
    exported through the module) set and clear it for finds named by Doujin
    Provider and gallery ID on the current Kavita server address, and return
    how many of them are stored finds. Dismissing a dismissed find keeps its
    first time. A search writes every column of a stored find except
    `found_at` and `dismissed_at`, so a dismissed find stays dismissed however
    often it is found again, and it is not counted as a new find. Nothing else
    records a dismissal: once maintenance deletes a dismissed find's row (its
    gallery was downloaded, or the archives it improves on were all deleted),
    a later search that finds the gallery again stores it as a new, waiting
    find.
  - Maintenance: `pruneBetterEditionSearch()` is the module's share of the
    daily database maintenance, for the memory (above), the finds and the
    fingerprints (`pruneStoredFingerprints()`). It
    deletes the finds no list needs any more, on any Kavita server
    address: those whose gallery is owned or downloaded, and those with no
    archive left to improve on, each one deleted (an Owned Copy without an
    archive does not keep the row). An owned or downloaded find is kept while
    another find on the same address, not itself owned or downloaded, names one
    of its archives: its row is what hides that find. This is decided after the
    storage lookups, from the rows as they are then. An
    archive counts as deleted only when it is missing and the nearest folder
    that remains is readable and not empty, so the finds of a library on an
    unmounted share are kept. The fingerprints of an archive are deleted by the
    same rule, and those of a gallery once no search has used them for 90 days
    (`used_at`, renewed at most once a day). The sweep is asynchronous: library storage is
    asked through `lib/storageLookups.ts` (within the server's limit of 16
    lookups at a time), each archive and folder once per sweep, and a later
    sweep asks afresh, since a share that was unmounted may be back. A find
    that a search stores again while the sweep waits on storage is kept: it
    was found for copies the search had just read. `index.ts` starts one
    sweep just after boot (`setImmediate`, so a slow share delays nothing of
    the startup) and hands it to `startDatabaseMaintenance()`
    (`db/index.ts`), whose one daily timer runs it after the retention sweep;
    `db/index.ts` knows none of these tables.
  - Routes (`routes/api/betterEditions.ts`, with the shared types and guards
    in `contracts/betterEditionSearch.ts`):
    - `GET /doujin/better-editions?view&offset&limit` (`view` is `waiting`,
      the default, or `dismissed`; limit 1 to 100, default 25) answers
      `{ items, total }`, the total being the view's. Covers are made public
      here with `publicCover()`; stored rows keep the raw URL. It answers 400
      for a view or page it does not have.
    - `GET /doujin/better-editions/count` answers `{ count }`, the total of
      the waiting view (`countWaitingBetterEditionFinds()`, which is the
      length of that list, so the two cannot disagree). Home reads it.
      Both endpoints return an ETag and answer 304 on unchanged revalidation.
    - `POST /doujin/better-editions/dismiss` and
      `POST /doujin/better-editions/restore` take
      `{ items: [{ source, galleryId }] }` with 1 to 100 finds and answer
      `{ ok: true }`. They answer 400 when the body names its finds wrongly
      (any other key included) and 404 when none of them is a stored find.
      Naming a find that is already in the view asked for is not an error.
    - `POST /doujin/better-editions/search` takes the Task's command
      (`{ seriesId }` or `{ libraryIds }`, with the optional
      `searchEverythingAgain`), resolves a series' name for the Tasks page and
      answers `202 { id }`. It answers 400 for a malformed command, 503 when
      Kavita is not connected, and 409 with the queue's reason while another
      search is queued or running. It does not ask Kavita whether the
      libraries exist or answer; the Task finds that out and fails with the
      reason.
    - `GET /doujin/better-editions/search` answers the queued or running
      search, else the latest one, else `null`: the whole Task. Its
      `progressDetail` is the search's last progress report
      (`readBetterEditionSearchProgress()`), also after it settled. Known
      limit: this status is not scoped to the Kavita server address, unlike
      the finds, the count and the ticked libraries. A Task does not record
      the server it searched, so after the saved Kavita server changes, the
      tab shows the outcome and the count of new finds of the last search on
      the previous server until a search runs on the new one. Scoping it
      needs the server address on the Task's command (stamped by both routes
      that start one) and a queue lookup of the latest Task for an address.
    - `GET` and `PUT /doujin/better-editions/libraries` read and replace the
      ticked libraries, `{ libraryIds }`: the libraries the Better editions
      tab searches. `services/betterEditionLibraries.ts` keeps them in
      `key_value_store` under `better-edition-libraries:<connection key>`, so
      they are scoped to the Kavita server address and nothing is ticked on a
      server until the user ticks a library. `PUT` answers what was saved,
      each ID once, and 400 for anything but up to 200 library IDs. A search
      does not read them: the web sends the ticked IDs in the command.

## Recommendations and Following

- `services/recommendations.ts` serializes displayed-set mutations and commits
  selections with serve history in a transaction. Dismissal, feedback and undo
  share eligibility and reconciliation. Taste aggregation lives in
  `recommendationProfile.ts`.
- Ranking (`recommendationRanking.ts`) scores a tag by its affinity
  (`tagAffinity`): the log of its share of the library over its usual share,
  shrunk towards zero when there is little evidence. The usual share comes from
  Hitomi's tag counts, scaled against the most common tags because the catalog's
  size is unknown (`usualTagShares`), or from the candidates themselves when a
  tag has no count. Adding a flat amount per matched tag would rank galleries by
  how many tags they have. Counts stay with the candidate pool, so a refresh that
  reuses the pool scores the same way. Terms are keyed by `termKey()`, which
  keeps `female:` and `male:` tags apart.
- `dismissed_galleries.reason` is `owned`, `disliked` or NULL (dismissed before
  the choice existed). Only `disliked` lowers scores, along with Kavita ratings
  of two stars or less. `owned` is a mild positive and NULL says nothing.
  Penalties compare the disliked galleries with the served and owned ones, so
  the user's favourite tags, which are on most picks, aren't punished.
- `npm run replay-recommendations --workspace @h-tosho/server -- <htosho.db>`
  checks a scoring change against real taste: it hides the most recent downloads
  and reports how highly they rank among picks that weren't downloaded, next to
  the v5.0.0 scoring. It works on a temporary copy of the database.
- `services/recommendationEligibility.ts` holds the dismissed gallery keys
  (`dismissed_galleries`) between eligibility passes, against its own
  `trackTopic()` topic, so any write to that table, by any module or raw SQL,
  makes the next pass re-read it.
- `contracts/recommendationFeedback.ts` holds how feedback compares artist and
  tag names and how each like, unlike, mute or unmute changes saved feedback
  (`applyFeedback`). The server saves feedback with it, and the web shows the
  same change before the server answers.
- Completed Hitomi and nHentai downloads without `gallery_tags` rows (legacy
  downloads, failed captures) get their tags backfilled in the background:
  generation starts the backfill and never awaits it, so a roll uses the tags
  that exist and later rolls pick up what it finds. At most one backfill runs
  at a time, each pass scrapes at most 25 galleries, unreachable galleries
  back off, and its failures are logged without reaching generation.
- Dismiss, undo and feedback do not check Doujin Provider names. Dismiss,
  "more like this" and mutes accept only a gallery served in a recommendation
  set: on today's displayed cards or in serve history (`recommendation_history`,
  30 days), from any Doujin Provider. Unserved spares are refused. Undo
  accepts only a gallery the user dismissed. Removing feedback (unlike, unmute) is accepted
  when that feedback exists, since liked galleries outlive history and the
  feedback manager unmutes with placeholder gallery IDs. Anything else is a
  `RecommendationTargetError`, which the routes answer with 400.
- `services/watchedSearches.ts` owns watches, folders, pause/cadence and the
  bounded due-work sweep (at most 20 due watches every 15 seconds, with
  per-watch ownership so checks never overlap). A check atomically commits
  seen/find/check bookkeeping; the first check seeds silently. Discord delivery
  is direct and deduplicated per source/gallery through a single send
  checkpoint on the discovery; outcomes are recorded in the check Task. There
  is no delivery queue, digest or backlog replay, and paused or edited watches
  never notify for obsolete work. When Discord answers 429, `notify()` in
  `notify/dispatcher.ts` waits as long as Discord asks and sends that alert
  again, up to three times. The wait happens inside the running Task, which
  logs it, and cancelling the Task ends it. No other failure is retried, since
  Discord may have accepted the message. Watches are read again after a wait.
- The Following feed memoizes each filter's History count and the removed
  watches that still have retained finds against its `trackTopic()` topic:
  triggers on `watched_search_new` (finds added, removed or re-attributed) and
  `watched_searches` (watches added, removed or refiled) report every write,
  so no write site clears the cache. A review or enrichment changes neither.
- E-Hentai is watchable like Hitomi and nHentai: Watch on its searches and All
  sources lanes, the add-watch form, Suggested Follows, the feed filter, review
  (alone or in mixed batches), Home and Discord all include it through the
  `watch` capability. Its other watch rules live in one shared module,
  `contracts/watchRules.ts`, which server and web both import. Its functions
  are keyed by source (`watchNeedsAccount`, `watchAccountReason`,
  `watchWaitingForAccountNote`, `watchRequestLimitWarning`,
  `normalizeWatchQuery`, `sameWatchQuery`) and hold the UI strings, and no
  other watch code checks the E-Hentai name. A check reads one list page, the
  same `FOLLOWING_SEARCH_LIMIT` (50) as other Doujin Providers, and shares the
  E-Hentai request gate with downloads and searches, so the web shows
  `watchRequestLimitWarning()` next to Watch on an E-Hentai search, whether or
  not Watch is enabled, and under the add-watch form while E-Hentai is chosen.
  There is no extra cap or pacing for E-Hentai watches. Watches follow the
  account's selected site; switching to ExHentai may bring one batch of
  ExHentai-only finds. An updated gallery version has a new identity, so it
  is a new find that the title-based duplicate check flags against the owned
  earlier version.
- E-Hentai watches need a saved E-Hentai account (`watchNeedsAccount`).
  `addWatchedSearch` refuses one without it (`watchAccountReason`), which
  covers the route and Suggested Follows; the web's add-watch form and Watch
  button show the same reason (`useWatchAccountReason`). Suggested Follows
  counts E-Hentai as a candidate only while an account is saved; otherwise the
  artist is offered on Hitomi or nHentai, and a suggestion fetched before the
  account was removed disables Follow with the reason. While no account is
  saved, checks skip E-Hentai watches without writing anything: no failed
  count, no last error, and `nextCheckAt` stays as it was. The schedule
  (`dueWatchedSearchIds`, `nextWatchedSearchDueAt`) leaves them out, so a
  sweep doesn't re-run just to skip them and they can't take a batch from
  other watches. Saving or removing the account wakes the schedule
  (`onEhentaiAccountChange`), and the next sweep checks them; a watch that has
  never succeeded seeds silently. `WatchedSearch.needsAccount` ("needs an
  E-Hentai account") is derived from the account on every read, never stored.
- A watch's query is saved in the form `normalizeWatchQuery()` gives it.
  `addWatchedSearch` applies it to every new watch. Hitomi and nHentai queries
  are only trimmed. An E-Hentai query always names its language, because a
  check sends only the query text: one without a language term is saved with
  `language:"english$"`, the Doujin Provider's default, and one with a term is
  kept as typed. An All sources lane passes its language option along, so an
  E-Hentai lane's `watchQuery` writes it back as `language:"<language>$"`
  (`ehentaiWatchQuery()` in the E-Hentai descriptor module; a lane searched in
  `all` languages also gets English). The E-Hentai adapter detects language
  terms with the same `ehentaiLanguageTerms()`. Watches saved before this
  (E-Hentai watches without a language term) are not migrated: matching
  compares both sides normalized (`sameWatchQuery`), so the web's `sameWatch`
  shows their search as watched, `addWatchedSearch` returns the existing watch
  instead of adding a duplicate, and Suggested Follows treats their artist as
  followed.
- `services/suggestedFollows.ts` suggests artists behind at least two downloaded
  galleries (a liked pick counts double) that no watch covers on any source and
  that are not muted or dismissed. It reads only local history. Following
  creates an ordinary named watch, compiled for the source most of that
  artist's galleries came from; dismissals are stored separately from
  recommendation feedback.
- Each find keeps its own gallery link (`watched_search_new.url`), and every
  download started from a find (the Following tab, its batch and merged
  downloads, and Home) sends that link. The download then resolves against the
  find's own site, so an ExHentai find stays on ExHentai after the account
  switches back to E-Hentai. Watch routes return each watch's latest finds with
  public covers (`publicWatchCovers`); the finds carry no source of their own,
  so the watch's source decides the proxy.
- No discovery, suggestion, refresh or notification path enqueues downloads.
  Credentials stay only in their settings.

## Usage reports

- `contracts/usageReport.ts` defines the anonymous usage report once: its
  fields, the rule each value follows (`parseUsageReport`, which refuses a
  missing or unknown field) and the bands counts are reported in
  (`sizeBand`, `followBand`). A report holds a random install ID, versions,
  platform, flags for the sources and features in use, bands and small capped
  counts; never an address, name, key, query, tag, title, path or exact count.
  The usage Worker checks H-Tosho's reports with the same rules, so a change to
  the contract is a change to the Worker's entry for H-Tosho too.
- `services/usageReport.ts` sends it to `USAGE_REPORT_URL`
  (`https://usage.hiranet.de/v1/h-tosho/reports`), an address released installs
  keep using. `startUsageReports()` is started only by `main()` in `index.ts`
  and stopped at shutdown; `createApp()`, the tests and the browser-test server
  start nothing. It checks 10 minutes after startup and then hourly.
- `GET /auth/status` during setup and `GET /settings` after sign-in both
  include `showUsageNotice`. Reports must be enabled for either screen to
  show the notice. A fresh database has no
  `usageNotice` key, so checks wait without creating an ID. Home sends
  `PUT /settings/usage-notice` with `shown` when at least half the notice is
  visible in the active tab. That stores `ready`, which upgrades already have.
  Choosing **Dismiss** or turning reports off stores `dismissed` for all sessions.
  A late `shown` cannot overwrite it. Both states allow the usual checks.
- A check (`reportUsage()`) sends nothing while **Send anonymous usage data**
  (`sendUsageData` in `key_value_store`, on unless saved as `false`) is off or
  `DO_NOT_TRACK` is set to anything but `0` or `false`, and then deletes
  `DATA_DIR/usage-report.json`, so reports turned on again come from a new ID.
  `PUT /settings/usage-data` deletes it at once when the setting is turned off.
  Otherwise the check makes that file (mode `0600`) with a random UUID v4 when
  it has none, and posts the report when none was accepted in the last 24
  hours: JSON, `User-Agent: H-Tosho/<version>`, no redirects followed, a
  15-second timeout. Only a 2xx answer records `last_report`, so anything else
  is tried again at the next hourly check. The first failure is logged once
  until a report gets through; each accepted report is logged. It never
  throws.
- Changing the report: the Worker refuses a report with a field it does not
  know or without one it expects, and installs keep sending the fields of the
  version they run. To add a field, make H-Tosho's entry in the Worker accept
  reports with and without it and deploy the Worker first; only then release a
  version that sends it. Add every new field to the README's list.

## Frontend

- `App.tsx` tracks the scroll position of `main` for each history entry.
  When the path changes, a new page starts at the top and Back or Forward
  restores the saved position as content loads. Pages handle their own
  changes within a path, including tabs, filters and Following searches.
- Shared `DialogContent` in `components/dialog.tsx` ignores outside presses on
  `[data-toast]` cards from `lib/toast.tsx`, including **Dismiss** and **Undo**.
  Other outside presses still reach the dialog’s own handler and Radix.
- `pages/Settings.tsx` translates old tab links and preserves the section
  fragment. `web/test/settingsInstructions.test.tsx` checks the tab names
  in documentation and server messages against the rendered Settings page
  with doujinshi features enabled so all tabs are visible.
- Pages and tests import named endpoints and types from `lib/api/<domain>`.
  Transport and errors live in `lib/api/core.ts`. Use its `apiFetch()` for
  changes so they carry the header the server requires. Each domain imports
  its response guards from `lib/api/responses/` or the shared server contracts.
  Home preloads alongside the session check, so its series review loads
  Identify and the series API only when opened. The sidebar loads the update
  API after a 1.5-second delay, during idle time when available.
- Pages, dialogs and cards that load on demand go through `lib/lazyPart.tsx`,
  never `React.lazy` directly. An update removes the hashed files an open tab
  still asks for, so `lazyPart()` then renders `ReloadMessage` in the part's
  place and `lazyDialog()` opens `ReloadDialog`, which works over any open
  dialog (`components/ReloadMessage.tsx`). `ReloadPrompt` opens the same dialog
  when the server refuses a change with `not-from-web-app`. Older tabs can
  show the reload instructions in the reply's error text. The message waits
  for the user to choose **Reload**. Other render errors reach
  `PageErrorBoundary`, around the page area and again around the whole app,
  so the router's own error page never shows.
- `lib/downloadStream.ts` shares a download event stream across tabs on the
  same origin. The Web Lock holder opens EventSource and relays updates over
  BroadcastChannel. A new leader's snapshot resynchronizes the remaining tabs.
  Browsers without either API open a stream per tab. The server limits streams
  to 32, coalesces pending progress per download and drops stalled connections
  after 30 seconds. The Download Manager windows histories over 100 rows and
  requests import state for mounted rows, including overscan and pinned rows.
- A localStorage hint lets a new tab start landing queries alongside the
  session check. Logout and unauthorized responses clear the hint. The server
  still authenticates each request.
- `components/AppUpdatesCard.tsx` reloads the page once an in-app update has
  restarted the server. It knows by the update status: only a new server process
  goes from an update's phases back to `idle`, since a failed update reports
  `failed`.
- React Router supports one navigation blocker at a time. Settings mounts
  `NavigationGuard` on its own page so `ComicInfoModal` can block navigation
  from Libraries or the Downloader while any archive has unsaved edits. The
  editor's existing discard dialog resets or resumes the blocked navigation.
  Reloads and leaving the site still use the browser's `beforeunload` prompt.
- `lib/settleTracker.ts` is the **Settle** tracker (see the
  [glossary](../GLOSSARY.md)), mounted once at the app root by
  `SettleTrackerProvider`. It runs the only Task list poll and receives every
  download list from `DownloadsProvider`. It decides which data each settled
  Task or download makes stale, keyed by Task type so that every type needs an
  entry. Series Tasks refresh only the series their payload names, and only
  the shelf of the library their payload or context names, with the Review
  Queue (every shelf when they name none); they leave Kavita's library list
  alone. `settling()` lists the Tasks that have settled while their stale
  data is still being refetched: Libraries keeps a syncing series Syncing
  until then, so a shelf read mid-sync never shows its old status. Callers
  that queue a Task refresh only data that shows the Task itself; whatever the
  Task writes is refreshed once it settles. `useTaskFresh(id)` reports when a
  Task's stale data has been refetched, which Libraries uses to show a match
  run's outcome. Keys of data a Settle can make stale are built only from
  `lib/queryKeys.ts`. A settled Better Edition Search refreshes
  `queryKeys.betterEditions()`, the prefix for its finds list, its search
  status and the count of waiting finds. A download that is queued, fails, is
  removed or completes refreshes the same prefix, because it hides finds or
  brings them back.
- `web/src/pages/downloader/` owns search transitions, selection,
  recommendation and watched-feed models, and focused presentation. Gallery
  components observe only their own download task through a query selector.
  `useUnifiedSearch.ts` and `UnifiedSearchTab.tsx` commit streamed provider
  pages, merge variant updates into earlier entries, and keep per-source retry
  offers client-side; the detail modal's **Available from** group re-targets
  the resolved variant. `ownership.ts` turns library reports into one verdict
  per card (in library, downloaded, possible duplicate, better edition).
- `downloader/BetterEditionsTab.tsx` is Discover's **Better editions** tab
  (`?tab=better-editions`). A **Waiting** / **Dismissed** filter chooses the
  view; the tab pages its finds (`queryKeys.betterEditions(view, page)`) and
  reads the initial search status (`queryKeys.betterEditionSearch()`) to choose
  between its empty states: no libraries ticked, no search yet, a search
  running, nothing waiting, and no dismissed finds.
  `downloader/BetterEditionSearchStatus.tsx` sits under the controls and shows
  the latest search from that same status, whichever way it was started: while
  the Task is queued or running, one line per Doujin Provider
  (`components/BetterEditionSearchLanes.tsx`, worded by
  `describeLaneProgress()`: artists done out of artists to search with a bar,
  or "Skipped: …" without one); once it has settled, how it ended (completed,
  completed with warnings, failed or cancelled) and its count of new finds.
  Both link to the Task. Everything shown comes from the Task and its
  `progressDetail`, so a reload shows the same. The status component selects
  live progress from the shared `queryKeys.jobs()` poll. The library controls
  receive only a searching flag. Progress and outcome are a status
  region (`role="status"`); while the search runs only the line that changed
  is read out. The Task's details on the Tasks page show the same lines, and
  the summary of a completed or cancelled search there links to the tab
  (`BETTER_EDITIONS_TAB` in `pages/downloader/state.ts`, the one place the web
  spells the tab's address).
  `downloader/BetterEditionSearchControls.tsx` is the top of the tab: the
  library picker (Kavita's libraries from `recommendationLibraries` in
  `lib/api/recommendations.ts`, the
  ticked ones from `queryKeys.betterEditionLibraries()`, saved on every
  toggle), **Find better editions** and **Search everything again**. Both
  buttons start one Task for the ticked libraries that Kavita still has. One
  `disabledReason` disables both and is shown beside them and tied to them
  with `aria-describedby`: Kavita unreachable or not connected (the library
  list failed to load), a search queued or running, or nothing ticked. While
  an E-Hentai account is saved (`useEhentaiAccount()`), a note under the
  buttons says that the search shares E-Hentai's request limit
  (`BETTER_EDITION_EHENTAI_LIMIT_NOTE` in `contracts/betterEditionSearch.ts`);
  it is part of the buttons' description too. The
  finds lists do not depend on Kavita, so they stay usable while the buttons
  are disabled. Each find is a `GalleryCard` with the Better edition
  verdict and the card's `improvesOn` line, which names the Owned Copies, with
  what the match rests on and the comparison with the first of them.
  Details, page preview and **Download** are the page's own
  (`GalleryDetailModal`, `useGalleryDownload`), so a find downloads by its own
  link through the **Download better edition** review.
  **Dismiss** and **Restore** are the card's `review` action, which Following
  also uses; its `wording` gives the tooltips and the accessible name for the
  list the card is in (Following's Inbox when left out). `useFindDismissal.ts`
  updates the cached pages at once: the card leaves its page (or comes back
  where it was), the views' totals and Home's count of waiting finds change
  with it, and reads of those already on their way are cancelled so they do
  not put the card back. Requests for one find are sent one after the other,
  so an Undo reaches the server after its dismissal; a refused request
  reverses only its own find's change. Once no request is left on its way,
  only the two views and the count (`queryKeys.betterEditions("waiting" |
"dismissed" | "count")`) are read again, never the search status. A
  dismissal shows a notice with **Undo**, and focus moves from the card that
  left to the next find, or to the filter when none is left.
  The finds lists have no polling of their own: the Settle tracker refreshes
  them. On
  Libraries, a series' ⋮ menu starts the search for that series and its toast
  links to the tab. Both places start a search through
  `useStartBetterEditionSearch()` (`lib/betterEditions.ts`), which refreshes
  the Task list and shows a refusal.
- Doujin Provider names, colours and sort menus come from the descriptors
  (`SOURCE_LABELS`, `SOURCE_COLORS`, `sortsFor` in `downloader/state.ts`, and
  `sourceDisplayName`). Do not add per-Doujin-Provider label or sort tables in
  the web. Search translation (`lib/searchTranslation.ts`) carries a sort over to
  the target Doujin Provider only when its descriptor offers that sort.
- Home reuses the Downloader's recommendation cache, watched inbox, gallery
  cards, previews and shared `useGalleryDownload` setup/duplicate/queue
  workflow. It lists matching candidates, provider updates for matched series,
  and new or better-edition Following finds; reviewing an update opens the
  normal comparison on the already-matched candidate.
- `pages/Home.tsx` composes memoized sections from `pages/home/`
  (`MatchesSection`, `FollowingSection`, `UpdatesSection`,
  `RecommendationsSection`, `ActivitySection`); each keeps its own paging and
  focus, so `J`/`K` and paging re-render one section. Home's lists poll once a
  minute and revalidate; a scan's or update check's progress comes from the
  Task list (`liveTask()`), and its Settle refreshes the list it wrote. Scan
  now and Check now show the queued Task from the enqueue reply.
- Home triage (Not a match, dismissing an update or a Following find, and their
  Undo) goes through `pages/home/useHomeTriage.ts`: the item leaves or rejoins
  its cached list at once (`pages/home/optimistic.ts`), a failure reverses
  exactly the items that change moved, decisions of one kind reach the server
  in order (a mutation `scope`), and the list is refetched once the last is
  answered; Home's polls wait meanwhile. Closing a review dialog refetches
  nothing: what the dialog saves without a Task (field protection, unmatch)
  refreshes the Home lists itself.
- `useLibraryMatchReports()` gathers galleries asked about within 50 ms into
  one `POST /downloads/library-matches`, so sections that resolve moments
  apart share a request. Home keeps those reports 5 minutes; when the
  completed-download index changes, only the galleries that changed (a
  download that completed, or one removed from the history) are evicted and
  checked again.
- Home's **Waiting for you** chips include the count of waiting Better Edition
  Search finds (`betterEditionWaitingCount` in `lib/api/home.ts`, key
  `queryKeys.betterEditions("count")`), linking to
  `/downloader?tab=better-editions` and left out at zero. The query has no
  polling: it sits under the `queryKeys.betterEditions()` prefix, so the
  refreshes above (a settled search, a dismissal or restore, a download that is
  queued, fails, is cancelled, is removed or completes) cover it. It is a separate number from Following's
  `betterEditionCount`, and it does not decide whether Home is caught up.

## Checks

Run `npm run typecheck`, `npm test`, and `npm run test:e2e` for changes across
these boundaries. Tests use isolated databases and provider fixtures; live
Kavita and external providers are exercised through fixtures, not a production
installation. Authenticated E-Hentai/ExHentai search, preview and download
against a real account remain owner-verified.
