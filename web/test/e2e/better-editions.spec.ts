import { expect, type Page } from "@playwright/test";
import { test } from "./webApp";
import { holdChunk, saveData } from "./chunks";
import { acceptEnqueuesAfterReview } from "./enqueue";
import { downloaderSettings, jobFixture, recommendationSet } from "./fixtures";
import { navigate } from "./navigation";

/** What the server's Better Edition Search fixture set up for this browser project. */
interface Fixture {
  libraryId: number;
  series: { id: number; name: string; ownedTitle: string; artist: string };
  quietSeries: { id: number; name: string };
  find: { source: string; galleryId: string; title: string; url: string };
}

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Home", exact: true })
  ).toBeVisible();
}

/** Real archives, a Kavita stand-in and stand-in Doujin Provider answers, on the server. */
async function setUp(page: Page, project: string): Promise<Fixture> {
  const response = await page.request.post(
    `/api/__test/better-editions/${project}`
  );
  expect(response.ok()).toBeTruthy();
  return response.json();
}

/** The Libraries shelf comes from Kavita, which the browser tests do not run. */
async function mockShelf(page: Page, fixture: Fixture) {
  await page.route("**/api/kavita/status", (route) =>
    route.fulfill({ json: { configured: true, version: "0.9.0" } })
  );
  await page.route("**/api/kavita/libraries", (route) =>
    route.fulfill({
      json: [{ id: fixture.libraryId, name: "E2E Doujinshi", seriesCount: 1 }],
    })
  );
  await page.route(
    `**/api/kavita/libraries/${fixture.libraryId}/series`,
    (route) =>
      route.fulfill({
        json: [
          {
            id: fixture.series.id,
            name: fixture.series.name,
            libraryId: fixture.libraryId,
            status: "unmatched",
            artists: [fixture.series.artist],
            tags: [],
          },
        ],
      })
  );
  await page.route(`**/api/libraries/${fixture.libraryId}/override`, (route) =>
    route.fulfill({
      json: { libraryId: fixture.libraryId, priority: [], autoMatch: false },
    })
  );
}

async function taskStatus(page: Page, id: number): Promise<string> {
  return (await (await page.request.get(`/api/jobs/${id}`)).json()).job.status;
}

/** Choose Find better editions in the fixture series' ⋮ menu. */
async function findBetterEditions(page: Page, fixture: Fixture) {
  await page
    .getByRole("button", { name: `Actions for ${fixture.series.name}` })
    .click();
  await page.getByRole("menuitem", { name: "Find better editions" }).click();
}

/** The tab's live line about the search: its progress while it runs, then its outcome. */
const searchStatus = (page: Page) =>
  page.getByRole("tabpanel").getByRole("status", {
    name: "Better Edition Search",
  });
/** One Doujin Provider's progress line. */
const lane = (page: Page, provider: string) =>
  searchStatus(page).getByRole("listitem").filter({ hasText: provider });

test.beforeEach(async ({ page }) => {
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({ json: recommendationSet() })
  );
  await page.route("**/api/settings/downloader", (route) =>
    route.fulfill({ json: downloaderSettings() })
  );
});

test.afterEach(async ({ page }, testInfo) => {
  const cleanup = await page.request.delete(
    `/api/__test/better-editions/${testInfo.project.name}`
  );
  expect(cleanup.ok()).toBeTruthy();
});

test("a series' menu starts a Better Edition Search, and its find is listed with the Owned Copy it improves on and downloads through the review", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  const project = testInfo.project.name;
  await signIn(page);
  const fixture = await setUp(page, project);
  await mockShelf(page, fixture);
  const panel = page.getByRole("tabpanel");

  // Before any search, the tab says where a search starts.
  await page.goto("/downloader?tab=better-editions");
  await expect(
    page.getByRole("tab", { name: "Better editions", exact: true })
  ).toHaveAttribute("aria-selected", "true");
  await expect(
    panel.getByText("No libraries ticked", { exact: true })
  ).toBeVisible();

  // The series' ⋮ menu queues the Task and links to the tab.
  await page.goto(`/libraries/${fixture.libraryId}`);
  await findBetterEditions(page, fixture);
  const queued = page
    .getByRole("status")
    .filter({ hasText: "Better Edition Search queued" });
  await expect(queued).toContainText(
    "Its finds are listed in Discover, under Better editions."
  );
  const active = (
    (await (await page.request.get("/api/jobs")).json()) as {
      id: number;
      type: string;
      status: string;
      payload: { seriesId?: number };
    }[]
  ).find((job) => job.type === "find-better-editions");
  expect(active?.payload.seriesId).toBe(fixture.series.id);

  // A second search is refused while that one runs, with the reason.
  await findBetterEditions(page, fixture);
  await expect(
    page.getByText(
      "A Better Edition Search is already queued or running. Start another once it has settled, or cancel it first.",
      { exact: true }
    )
  ).toBeVisible();

  await queued.getByRole("button", { name: "Open Better editions" }).click();
  await expect(page).toHaveURL(/\/downloader\?tab=better-editions$/);
  await expect(searchStatus(page)).toContainText(
    "Better Edition Search running"
  );
  await expect(panel.getByRole("link", { name: "View Task" })).toHaveAttribute(
    "href",
    `/jobs?job=${active!.id}`
  );

  // Once the Task settles the find is listed, without a reload.
  await page.request.post(`/api/__test/better-editions/${project}/release`);
  await expect
    .poll(() => taskStatus(page, active!.id), { timeout: 15_000 })
    .toBe("completed");
  const card = panel
    .getByRole("article")
    .filter({ hasText: fixture.find.title });
  await expect(card).toBeVisible({ timeout: 15_000 });
  // The verdict sits on the cover, or beside the source at phone width.
  await expect(
    card.getByText("Better edition", { exact: true }).filter({ visible: true })
  ).toHaveCount(1);
  await expect(
    card.getByText(`Improves on ${fixture.series.ownedTitle}`, { exact: true })
  ).toBeVisible();
  // The stand-in gallery lists no cover to compare.
  await expect(
    card.getByText("Title match only", { exact: true })
  ).toBeVisible();
  // The list fits a phone: nothing scrolls sideways.
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth <=
        document.documentElement.clientWidth
    )
  ).toBe(true);

  // The existing preview opens from the card.
  const viewDetails = card.getByRole("button", {
    name: `View details for ${fixture.find.title}`,
  });
  await viewDetails.click();
  const details = page.getByRole("dialog");
  await expect(details.getByText(fixture.find.title).first()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(details).toBeHidden();
  // Focus returns just after the dialog is gone; Enter below must not land here.
  await expect(viewDetails).toBeFocused();

  // Download, from the keyboard, opens the Download better edition review.
  const sent = await acceptEnqueuesAfterReview(page, 4100);
  const download = card.getByRole("button", {
    name: `Download ${fixture.find.title}`,
  });
  await download.focus();
  await page.keyboard.press("Enter");
  const review = page.getByRole("dialog");
  await expect(
    review.getByRole("heading", { name: "Better edition available" })
  ).toBeVisible();
  await expect(
    review.getByText(fixture.series.ownedTitle, { exact: true })
  ).toBeVisible();
  await review
    .getByRole("button", { name: "Download better edition", exact: true })
    .click();
  // The first enqueue is refused for review; the approved one follows.
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]).toMatchObject({
    source: fixture.find.source,
    galleryId: fixture.find.galleryId,
    url: fixture.find.url,
    allowDuplicate: true,
  });
});

test("opening a find's details keeps the Better editions list on screen while the details load", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  const project = testInfo.project.name;
  // Data Saver skips the idle warm-up, so only pointing at a card fetches the details.
  await page.addInitScript(saveData);
  const details = await holdChunk(page, "GalleryDetailModal");
  await signIn(page);
  const fixture = await setUp(page, project);
  const started = await page.request.post(
    "/api/doujin/better-editions/search",
    { data: { seriesId: fixture.series.id } }
  );
  expect(started.status()).toBe(202);
  const { id } = await started.json();
  await page.request.post(`/api/__test/better-editions/${project}/release`);
  await expect
    .poll(() => taskStatus(page, id), { timeout: 15_000 })
    .toBe("completed");

  await page.goto("/downloader?tab=better-editions");
  const panel = page.getByRole("tabpanel");
  const card = panel
    .getByRole("article")
    .filter({ hasText: fixture.find.title });
  const open = card.getByRole("button", {
    name: `View details for ${fixture.find.title}`,
  });
  await expect(card).toBeVisible();
  expect(details.requests()).toBe(0);

  // Pointing at the card starts fetching the details ahead of the click.
  await open.hover();
  await expect.poll(() => details.requests()).toBe(1);

  // While the details are still on their way, the list stays on screen.
  await open.click();
  await expect(card).toBeVisible();
  await expect(
    panel.getByRole("radiogroup", { name: "Finds shown" })
  ).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  details.release();
  await expect(
    page.getByRole("dialog").getByText(fixture.find.title).first()
  ).toBeVisible();
  expect(details.requests()).toBe(1);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(card).toBeVisible();
});

test("after a search that found nothing, the tab says nothing is waiting", async ({
  page,
}, testInfo) => {
  const project = testInfo.project.name;
  await signIn(page);
  const fixture = await setUp(page, project);
  const started = await page.request.post(
    "/api/doujin/better-editions/search",
    { data: { seriesId: fixture.quietSeries.id } }
  );
  expect(started.status()).toBe(202);
  const { id } = await started.json();
  await expect
    .poll(() => taskStatus(page, id), { timeout: 15_000 })
    .toBe("completed");

  await page.goto("/downloader?tab=better-editions");

  const panel = page.getByRole("tabpanel");
  await expect(
    panel.getByText("No better editions waiting", { exact: true })
  ).toBeVisible();
  await expect(panel.getByText("No search yet")).toHaveCount(0);
});

test("while a search runs the tab shows each Doujin Provider's progress, the same after a reload, then the outcome with its new finds", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  const project = testInfo.project.name;
  await signIn(page);
  const fixture = await setUp(page, project);
  const started = await page.request.post(
    "/api/doujin/better-editions/search",
    { data: { libraryIds: [fixture.libraryId] } }
  );
  expect(started.status()).toBe(202);
  const { id } = await started.json();
  const panel = page.getByRole("tabpanel");
  const task = panel.getByRole("link", { name: "View Task" });

  await page.goto("/downloader?tab=better-editions");

  const whileRunning = async () => {
    await expect(searchStatus(page)).toContainText(
      "Better Edition Search running"
    );
    // Hitomi waits on its first artist; nHentai has searched both.
    await expect(lane(page, "Hitomi.la")).toContainText("0 of 2 artists");
    await expect(
      lane(page, "Hitomi.la").getByRole("progressbar")
    ).toHaveAttribute("aria-valuenow", "0");
    await expect(lane(page, "nHentai")).toContainText("2 of 2 artists, done");
    await expect(
      lane(page, "nHentai").getByRole("progressbar")
    ).toHaveAttribute("aria-valuenow", "2");
    await expect(task).toHaveAttribute("href", `/jobs?job=${id}`);
  };
  await whileRunning();
  // The progress is the Task's, not the page's: a reload shows it again.
  await page.reload();
  await whileRunning();
  // The lines fit a phone: nothing scrolls sideways.
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth <=
        document.documentElement.clientWidth
    )
  ).toBe(true);

  // Once the Task settles the tab says how it ended and what it found.
  await page.request.post(`/api/__test/better-editions/${project}/release`);
  await expect(searchStatus(page)).toContainText("Last search completed", {
    timeout: 15_000,
  });
  await expect(searchStatus(page)).toContainText("1 new find");
  await expect(searchStatus(page).getByRole("listitem")).toHaveCount(0);
  await expect(task).toHaveAttribute("href", `/jobs?job=${id}`);
  await expect(
    panel.getByRole("article").filter({ hasText: fixture.find.title })
  ).toBeVisible({ timeout: 15_000 });
});

/** A running search as the status route returns it: one provider at work, one skipped, one stopped. */
const running = (hitomiDone: number) =>
  jobFixture({
    id: 77,
    type: "find-better-editions",
    payload: { libraryIds: [1] },
    status: "running",
    startedAt: "2026-12-03T08:00:00Z",
    progressCurrent: hitomiDone,
    progressTotal: 12,
    progressDetail: {
      lanes: [
        {
          source: "hitomi",
          state: "searching",
          artistsDone: hitomiDone,
          artistsTotal: 12,
        },
        {
          source: "nhentai",
          state: "skipped",
          artistsDone: 0,
          artistsTotal: 0,
          reason: "every artist was searched in the last 30 days",
        },
        {
          source: "ehentai",
          state: "stopped",
          artistsDone: 4,
          artistsTotal: 9,
          reason: "3 queries in a row failed",
        },
      ],
      newFinds: 2,
    },
  });

test("a Doujin Provider that is not searched shows as skipped, progress advances without a reload, and each outcome is stated with its new finds", async ({
  page,
}) => {
  const settled = (
    status: "completed" | "cancelled" | "failed",
    result: unknown = null
  ) => ({
    ...running(5),
    status,
    result,
    errorMessage: status === "failed" ? "Kavita did not answer" : null,
    finishedAt: "2026-12-03T08:10:00Z",
  });
  let reply = running(3);
  let statusReads = 0;
  let jobsReads = 0;
  await page.route("**/api/doujin/better-editions/search", (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    statusReads++;
    return route.fulfill({ json: reply });
  });
  await page.route("**/api/jobs", (route) => {
    jobsReads++;
    return route.fulfill({ json: [reply] });
  });
  await signIn(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const panel = page.getByRole("tabpanel");
  const status = searchStatus(page);
  const task = panel.getByRole("link", { name: "View Task" });

  await page.goto("/downloader?tab=better-editions");

  await expect(status).toContainText("2 new finds so far");
  await expect(lane(page, "Hitomi.la")).toContainText("3 of 12 artists");
  // Skipped is said in words and has no bar to read as zero progress.
  await expect(lane(page, "nHentai")).toContainText(
    "Skipped: every artist was searched in the last 30 days"
  );
  await expect(lane(page, "nHentai").getByRole("progressbar")).toHaveCount(0);
  await expect(lane(page, "E-Hentai")).toContainText(
    "Stopped at 4 of 9 artists: 3 queries in a row failed"
  );
  await expect(task).toHaveAttribute("href", "/jobs?job=77");
  // Nothing keeps moving when reduced motion is requested.
  await expect
    .poll(() =>
      status.evaluate(
        (element) =>
          element
            .getAnimations({ subtree: true })
            .filter((animation) => animation.playState === "running").length
      )
    )
    .toBe(0);

  // Only the shared Tasks poll should be driving the lanes.
  const jobsBefore = jobsReads;
  const start = panel.getByRole("button", {
    name: "Find better editions",
    exact: true,
  });
  await expect(start).toBeDisabled();
  reply = running(4);
  await expect(lane(page, "Hitomi.la")).toContainText("4 of 12 artists", {
    timeout: 10_000,
  });
  await expect(
    lane(page, "Hitomi.la").getByRole("progressbar")
  ).toHaveAttribute("aria-valuenow", "4");

  reply = running(5);
  await expect(lane(page, "Hitomi.la")).toContainText("5 of 12 artists", {
    timeout: 10_000,
  });
  expect(jobsReads).toBeGreaterThanOrEqual(jobsBefore + 2);
  expect(statusReads).toBe(1);
  await expect(start).toBeDisabled();

  // Cancelled: what it stored before it stopped still counts.
  reply = settled("cancelled");
  await expect(status).toContainText("Last search was cancelled", {
    timeout: 10_000,
  });
  await expect(status).toContainText("2 new finds");
  await expect(status.getByRole("listitem")).toHaveCount(0);
  await expect(task).toHaveAttribute("href", "/jobs?job=77");

  reply = settled("failed");
  await page.reload();
  await expect(status).toContainText("Last search failed");
  await expect(status).toContainText("2 new finds");
  await expect(task).toHaveAttribute("href", "/jobs?job=77");

  reply = settled("completed", {
    providers: [
      { source: "hitomi", artistsSearched: 12, limitReached: [] },
      {
        source: "ehentai",
        artistsSearched: 1,
        limitReached: [],
        failed: 3,
        stopped: { reason: "3 queries in a row failed", artistsLeft: 8 },
      },
    ],
    newFinds: 2,
    missingMetadata: 0,
  });
  await page.reload();
  await expect(status).toContainText("Last search completed with warnings");
  await expect(status).toContainText("2 new finds");

  // A search from before progress was kept still states its outcome.
  reply = {
    ...settled("completed", {
      providers: [{ source: "hitomi", artistsSearched: 1, limitReached: [] }],
      newFinds: 0,
      missingMetadata: 0,
    }),
    progressDetail: undefined,
  };
  await page.reload();
  await expect(status).toContainText("Last search completed");
  await expect(status).not.toContainText("with warnings");
  await expect(status).toContainText("No new finds");
});

test("a find is dismissed from its card, stays under Dismissed when found again, and is restored to the waiting list", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  const project = testInfo.project.name;
  await signIn(page);
  const fixture = await setUp(page, project);
  /** Run the fixture series' search to its end. */
  const search = async () => {
    const started = await page.request.post(
      "/api/doujin/better-editions/search",
      { data: { seriesId: fixture.series.id } }
    );
    expect(started.status()).toBe(202);
    const { id } = await started.json();
    await page.request.post(`/api/__test/better-editions/${project}/release`);
    await expect
      .poll(() => taskStatus(page, id), { timeout: 15_000 })
      .toBe("completed");
  };
  await search();

  await page.goto("/downloader?tab=better-editions");
  const panel = page.getByRole("tabpanel");
  const card = panel
    .getByRole("article")
    .filter({ hasText: fixture.find.title });
  const filter = panel.getByRole("radiogroup", { name: "Finds shown" });
  const waiting = filter.getByRole("radio", { name: "Waiting", exact: true });
  const dismissedFilter = filter.getByRole("radio", {
    name: "Dismissed",
    exact: true,
  });
  const dismiss = card.getByRole("button", {
    name: `Dismiss ${fixture.find.title}`,
  });
  await expect(waiting).toBeChecked();
  await expect(card).toBeVisible();
  // A waiting find offers Dismiss next to Download.
  await expect(
    card.getByRole("button", { name: `Download ${fixture.find.title}` })
  ).toBeVisible();

  // Dismiss, from the keyboard: the find leaves the waiting list.
  await dismiss.focus();
  await page.keyboard.press("Enter");
  await expect(card).toHaveCount(0);
  await expect(
    panel.getByText("No better editions waiting", { exact: true })
  ).toBeVisible();
  // Focus is not dropped with the card: it moves to the filter.
  await expect(waiting).toBeFocused();

  // A dismissal can be taken back where it was made.
  const notice = page
    .getByRole("status")
    .filter({ hasText: "moved to Dismissed" });
  await expect(notice).toContainText(fixture.find.title);
  await notice.getByRole("button", { name: "Undo" }).click();
  await expect(card).toBeVisible();
  await dismiss.click();
  await expect(card).toHaveCount(0);

  // The Dismissed filter lists it, with the Owned Copy it improves on.
  await dismissedFilter.click();
  await expect(dismissedFilter).toBeChecked();
  await expect(card).toBeVisible();
  await expect(
    card.getByText(`Improves on ${fixture.series.ownedTitle}`, { exact: true })
  ).toBeVisible();
  await expect(dismiss).toHaveCount(0);
  const restore = card.getByRole("button", {
    name: `Restore ${fixture.find.title}`,
  });
  await expect(restore).toBeVisible();

  // A later search finds the gallery again and leaves it dismissed.
  await search();
  await page.reload();
  await expect(waiting).toBeChecked();
  await expect(
    panel.getByText("No better editions waiting", { exact: true })
  ).toBeVisible();
  await expect(card).toHaveCount(0);
  await dismissedFilter.click();
  await expect(card).toBeVisible();

  // Restore returns it to the waiting list.
  await restore.click();
  await expect(card).toHaveCount(0);
  await expect(
    panel.getByText("No dismissed finds", { exact: true })
  ).toBeVisible();
  await waiting.click();
  await expect(card).toBeVisible();
  await expect(dismiss).toBeVisible();
});

test("Find better editions is disabled until a library is ticked, then starts one search for the ticked libraries", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  const project = testInfo.project.name;
  await signIn(page);
  const fixture = await setUp(page, project);
  const panel = page.getByRole("tabpanel");
  const picker = panel.getByRole("group", {
    name: "Libraries to search for better editions",
  });
  const library = picker.getByRole("button", { name: "E2E Doujinshi" });
  const find = panel.getByRole("button", {
    name: "Find better editions",
    exact: true,
  });
  const again = panel.getByRole("button", {
    name: "Search everything again",
    exact: true,
  });
  const searches = async () =>
    (
      (await (await page.request.get("/api/jobs")).json()) as {
        id: number;
        type: string;
        status: string;
        payload: { libraryIds?: number[]; searchEverythingAgain?: boolean };
      }[]
    ).filter((job) => job.type === "find-better-editions");

  // Nothing is ticked at first: the button is disabled and says why.
  await page.goto("/downloader?tab=better-editions");
  await expect(library).toHaveAttribute("aria-pressed", "false");
  await expect(find).toBeDisabled();
  await expect(again).toBeDisabled();
  await expect(find).toHaveAccessibleDescription(
    /Tick at least one library to search\./
  );
  await expect(
    panel.getByText("Tick at least one library to search.", { exact: true })
  ).toBeVisible();
  await expect(
    panel.getByText("No libraries ticked", { exact: true })
  ).toBeVisible();

  // Ticking a library, from the keyboard, enables it.
  await library.focus();
  await page.keyboard.press("Enter");
  await expect(library).toHaveAttribute("aria-pressed", "true");
  await expect(find).toBeEnabled();
  await expect(panel.getByText("No search yet", { exact: true })).toBeVisible();

  // The ticked library is remembered.
  await page.reload();
  await expect(library).toHaveAttribute("aria-pressed", "true");
  await expect(find).toBeEnabled();

  // One Task starts for the ticked libraries.
  await find.click();
  await expect(searchStatus(page)).toContainText(
    "Better Edition Search running"
  );
  const [started, ...others] = await searches();
  expect(others).toEqual([]);
  expect(started.payload).toEqual({ libraryIds: [fixture.libraryId] });

  // While it is queued or running, both buttons are disabled and say why.
  await expect(find).toBeDisabled();
  await expect(again).toBeDisabled();
  await expect(find).toHaveAccessibleDescription(
    /A Better Edition Search is already queued or running\./
  );
  // The controls fit a phone: nothing scrolls sideways.
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth <=
        document.documentElement.clientWidth
    )
  ).toBe(true);

  // Once the Task settles its find is listed and a search can start again.
  await page.request.post(`/api/__test/better-editions/${project}/release`);
  await expect
    .poll(() => taskStatus(page, started.id), { timeout: 15_000 })
    .toBe("completed");
  await expect(
    panel.getByRole("article").filter({ hasText: fixture.find.title })
  ).toBeVisible({ timeout: 15_000 });
  await expect(find).toBeEnabled();

  // Search everything again starts a search that ignores what was searched.
  await again.click();
  await expect
    .poll(async () => (await searches()).length, { timeout: 15_000 })
    .toBe(2);
  const repeated = (await searches()).find((job) => job.id !== started.id);
  expect(repeated?.payload).toEqual({
    libraryIds: [fixture.libraryId],
    searchEverythingAgain: true,
  });
  await expect
    .poll(() => taskStatus(page, repeated!.id), { timeout: 15_000 })
    .toBe("completed");
});

test("while Kavita is unreachable the button says why, and stored finds are still listed and download", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  const project = testInfo.project.name;
  await signIn(page);
  const fixture = await setUp(page, project);
  // A find from an earlier search.
  const earlier = await page.request.post(
    "/api/doujin/better-editions/search",
    { data: { seriesId: fixture.series.id } }
  );
  expect(earlier.status()).toBe(202);
  await page.request.post(`/api/__test/better-editions/${project}/release`);
  await expect
    .poll(async () => taskStatus(page, (await earlier.json()).id), {
      timeout: 15_000,
    })
    .toBe("completed");
  // Kavita stops answering.
  await page.route("**/api/recommendations/libraries", (route) =>
    route.fulfill({
      status: 502,
      json: { error: "Kavita did not answer at http://kavita.example" },
    })
  );

  await page.goto("/downloader?tab=better-editions");

  const panel = page.getByRole("tabpanel");
  const find = panel.getByRole("button", {
    name: "Find better editions",
    exact: true,
  });
  await expect(find).toBeDisabled();
  await expect(find).toHaveAccessibleDescription(
    /Kavita is unreachable, so a search cannot start\./
  );
  await expect(
    panel.getByText("Kavita is unreachable, so a search cannot start.", {
      exact: false,
    })
  ).toBeVisible();
  const card = panel
    .getByRole("article")
    .filter({ hasText: fixture.find.title });
  await expect(card).toBeVisible();
  await expect(
    card.getByText(`Improves on ${fixture.series.ownedTitle}`, { exact: true })
  ).toBeVisible();
  await acceptEnqueuesAfterReview(page, 4300);
  await card
    .getByRole("button", { name: `Download ${fixture.find.title}` })
    .click();
  await expect(
    page
      .getByRole("dialog")
      .getByRole("heading", { name: "Better edition available" })
  ).toBeVisible();
});

/** Stand-in finds lists of `totals[view]` finds each, served a page at a time, with every request recorded. */
async function stubFinds(
  page: Page,
  totals: { waiting: number; dismissed: number }
) {
  const requests: { view: string; offset: number }[] = [];
  let hold: Promise<void> | null = null;
  await page.route(
    (url) => url.pathname === "/api/doujin/better-editions",
    async (route) => {
      const url = new URL(route.request().url());
      const view =
        url.searchParams.get("view") === "dismissed" ? "dismissed" : "waiting";
      const offset = Number(url.searchParams.get("offset"));
      const limit = Number(url.searchParams.get("limit"));
      requests.push({ view, offset });
      await hold;
      const total = totals[view];
      const label = view === "dismissed" ? "Dismissed" : "Waiting";
      const items = Array.from(
        { length: Math.max(0, Math.min(limit, total - offset)) },
        (_, index) => {
          const n = offset + index + 1;
          return {
            source: "hitomi",
            galleryId: `${view}-${n}`,
            title: `${label} find ${n}`,
            artists: ["Stand-in Artist"],
            language: "english",
            pageCount: 20,
            coverUrl: null,
            url: null,
            foundAt: "2026-12-01T08:00:00Z",
            ownedCopies: [
              {
                title: `Owned copy ${n}`,
                source: "hitomi",
                galleryId: `owned-${n}`,
              },
            ],
          };
        }
      );
      await route.fulfill({ json: { items, total } });
    }
  );
  return {
    requests,
    /** Keep listing requests waiting until the returned release is called. */
    hold() {
      let release!: () => void;
      hold = new Promise((resolve) => (release = resolve));
      return () => {
        hold = null;
        release();
      };
    },
  };
}

const findCard = (page: Page, title: string) =>
  page
    .getByRole("tabpanel")
    .getByRole("article")
    .filter({ has: page.getByText(title, { exact: true }) });
const pager = (page: Page) =>
  page.getByRole("tabpanel").getByRole("navigation", { name: "Pages" });

/** An archive a stand-in find improves on. */
const copy = (title: string, match?: string) => ({
  title,
  source: "library",
  galleryId: title,
  path: `/library/${title}.cbz`,
  ...(match ? { match } : {}),
});

test("a find's card states what its match with the first Owned Copy rests on", async ({
  page,
}) => {
  await signIn(page);
  const finds = {
    "Same cover": [copy("Lantern Keeper", "cover")],
    "Another cover": [copy("Harbour Light", "title")],
    "Same pages": [copy("Winter Garden", "pages")],
    "Other pages": [copy("Glass Orchard", "pages-different")],
    "Several copies": [
      copy("Quiet Meadow", "cover"),
      copy("Quiet Meadow, scanned", "title"),
    ],
    "Earlier find": [copy("Paper Boats")],
  };
  await page.route(
    (url) => url.pathname === "/api/doujin/better-editions",
    (route) =>
      route.fulfill({
        json: {
          items: Object.entries(finds).map(([title, ownedCopies]) => ({
            source: "hitomi",
            galleryId: title,
            title,
            artists: ["Stand-in Artist"],
            language: "english",
            pageCount: 20,
            coverUrl: null,
            url: null,
            foundAt: "2026-12-01T08:00:00Z",
            ownedCopies,
          })),
          total: 6,
        },
      })
  );

  await page.goto("/downloader?tab=better-editions");

  const improvesOn = (title: string) =>
    findCard(page, title).locator("[data-improves-on]");
  await expect(improvesOn("Same cover")).toHaveText(
    "Improves on Lantern KeeperCover matches"
  );
  await expect(improvesOn("Another cover")).toHaveText(
    "Improves on Harbour LightTitle match only"
  );
  await expect(improvesOn("Same pages")).toHaveText(
    "Improves on Winter GardenPages match"
  );
  await expect(improvesOn("Other pages")).toHaveText(
    "Improves on Glass OrchardPages look different"
  );
  // That is information: the find can still be downloaded.
  await expect(
    findCard(page, "Other pages").getByRole("button", { name: /^Download/ })
  ).toBeEnabled();
  await expect(improvesOn("Several copies")).toHaveText(
    "Improves on Quiet Meadowand 1 more copyCover matches"
  );
  await expect(improvesOn("Earlier find")).toHaveText(
    "Improves on Paper Boats"
  );
});

const size = (width: number, height: number) => ({ width, height });

test("a find's card compares page sizes and page counts with the first Owned Copy, and notes a lower resolution and missing pages", async ({
  page,
}) => {
  await signIn(page);
  const sized = (
    title: string,
    pageCount?: number,
    pageSize?: ReturnType<typeof size>
  ) => ({
    ...copy(title, "cover"),
    ...(pageCount ? { pageCount } : {}),
    ...(pageSize ? { pageSize } : {}),
  });
  const large = size(1000, 1400);
  /** Each find's own page count and page size, the copies it names, and what its card says after the evidence. */
  const finds: Record<
    string,
    {
      pageCount: number | null;
      pageSize?: ReturnType<typeof size>;
      copies: ReturnType<typeof copy>[];
      facts?: string;
      notes?: string[];
    }
  > = {
    Sharper: {
      pageCount: 31,
      pageSize: size(2560, 3620),
      copies: [sized("Lantern Keeper", 32, size(1280, 1810))],
      facts: "1280×1810 → 2560×3620 · 32 → 31 pages",
    },
    // 70% of the pixels and two pages fewer are the last to pass without a note.
    "Just enough": {
      pageCount: 30,
      pageSize: size(700, 1400),
      copies: [sized("Harbour Light", 32, large)],
      facts: "1000×1400 → 700×1400 · 32 → 30 pages",
    },
    "Blurry and short": {
      pageCount: 29,
      pageSize: size(699, 1400),
      copies: [sized("Winter Garden", 32, large)],
      facts: "1000×1400 → 699×1400 · 32 → 29 pages",
      notes: ["Lower resolution", "Fewer pages"],
    },
    "No find size": {
      pageCount: 12,
      copies: [sized("Glass Orchard", 32, large)],
      facts: "32 → 12 pages",
      notes: ["Fewer pages"],
    },
    "No page counts": {
      pageCount: null,
      pageSize: size(500, 700),
      copies: [sized("Quiet Meadow", undefined, large)],
      facts: "1000×1400 → 500×700",
      notes: ["Lower resolution"],
    },
    // The second copy is sharper and longer, and says nothing here.
    "Several copies": {
      pageCount: 20,
      pageSize: large,
      copies: [
        sized("Paper Boats", 20, large),
        sized("Paper Boats, scanned", 40, size(3000, 4200)),
      ],
      facts: "1000×1400 → 1000×1400 · 20 → 20 pages",
    },
    "Earlier find": { pageCount: 20, copies: [sized("Snow Country")] },
  };
  await page.route(
    (url) => url.pathname === "/api/doujin/better-editions",
    (route) =>
      route.fulfill({
        json: {
          items: Object.entries(finds).map(
            ([title, { pageCount, pageSize, copies }]) => ({
              source: "hitomi",
              galleryId: title,
              title,
              artists: ["Stand-in Artist"],
              language: "english",
              pageCount,
              ...(pageSize ? { pageSize } : {}),
              coverUrl: null,
              url: null,
              foundAt: "2026-12-01T08:00:00Z",
              ownedCopies: copies,
            })
          ),
          total: Object.keys(finds).length,
        },
      })
  );

  await page.goto("/downloader?tab=better-editions");

  for (const [title, { facts, notes = [] }] of Object.entries(finds)) {
    const card = findCard(page, title);
    await expect(
      card.getByText("Cover matches", { exact: true })
    ).toBeVisible();
    const comparison = card.locator("[data-copy-comparison]");
    await expect(comparison).toHaveCount(facts ? 1 : 0);
    if (facts)
      await expect(comparison.locator("[aria-hidden]").first()).toHaveText(
        facts
      );
    for (const note of ["Lower resolution", "Fewer pages"])
      await expect(card.getByText(note, { exact: true })).toHaveCount(
        notes.includes(note) ? 1 : 0
      );
    // The notes inform: every find can still be downloaded.
    await expect(card.getByRole("button", { name: /^Download/ })).toBeEnabled();
  }

  // A screen reader hears which side is which, and the notes.
  await expect(findCard(page, "Blurry and short").locator("[data-improves-on]"))
    .toMatchAriaSnapshot(`
    - paragraph: "Improves on Winter Garden Cover matches Page size: 1000 by 1400 in your copy, 699 by 1400 in this gallery. Pages: 32 in your copy, 29 in this gallery. Lower resolution Fewer pages"
  `);
  await expect(
    findCard(page, "Several copies").getByText("and 1 more copy")
  ).toBeVisible();
  // Page counts that don't fit beside the page sizes go on their own line, and no separator is left hanging.
  const layout = () =>
    findCard(page, "Sharper")
      .locator("[data-separator]")
      .evaluate((separator) => {
        const value = separator.parentElement!;
        const line = value.parentElement!;
        const box = line.parentElement!.getBoundingClientRect();
        return {
          wrapped:
            value.offsetTop > (line.children[0] as HTMLElement).offsetTop,
          separatorShown: separator.getBoundingClientRect().right > box.left,
        };
      });
  const viewport = page.viewportSize()!;
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect.poll(layout).toEqual({ wrapped: true, separatorShown: false });
  await page.setViewportSize({ width: 412, height: 900 });
  await expect.poll(layout).toEqual({ wrapped: false, separatorShown: true });
  await page.setViewportSize(viewport);
  // The comparison fits its card at every width.
  expect(
    await page
      .locator("[data-improves-on]")
      .evaluateAll((all) => all.every((el) => el.scrollWidth <= el.clientWidth))
  ).toBe(true);
});

test("switching Discover tabs and back keeps the Better editions view and page", async ({
  page,
}) => {
  await signIn(page);
  await stubFinds(page, { waiting: 30, dismissed: 26 });
  const panel = page.getByRole("tabpanel");
  const filter = panel.getByRole("radiogroup", { name: "Finds shown" });
  const dismissedFilter = filter.getByRole("radio", {
    name: "Dismissed",
    exact: true,
  });

  await page.goto("/downloader?tab=better-editions");
  await expect(findCard(page, "Waiting find 1")).toBeVisible();
  await dismissedFilter.click();
  await expect(findCard(page, "Dismissed find 1")).toBeVisible();
  await pager(page).getByRole("button", { name: "2", exact: true }).click();
  await expect(findCard(page, "Dismissed find 13")).toBeVisible();

  // Checking Downloads does not lose the place.
  await page.getByRole("tab", { name: /^Downloads/ }).click();
  await expect(page.getByRole("tab", { name: /^Downloads/ })).toHaveAttribute(
    "aria-selected",
    "true"
  );
  await page.getByRole("tab", { name: "Better editions", exact: true }).click();

  await expect(dismissedFilter).toBeChecked();
  await expect(findCard(page, "Dismissed find 13")).toBeVisible();
  await expect(
    pager(page).getByRole("button", { name: "2", exact: true })
  ).toHaveAttribute("aria-current", "page");
});

test("pointing at or focusing Next fetches the next page of finds ahead, so it shows at once", async ({
  page,
}) => {
  await signIn(page);
  const finds = await stubFinds(page, { waiting: 30, dismissed: 0 });
  const next = pager(page).getByRole("button", { name: /^Next/ });
  const fetched = (offset: number) =>
    finds.requests.filter(
      (request) => request.view === "waiting" && request.offset === offset
    ).length;

  await page.goto("/downloader?tab=better-editions");
  await expect(findCard(page, "Waiting find 1")).toBeVisible();
  expect(fetched(12)).toBe(0);

  // The pointer reaching Next fetches page 2 of the same list.
  await next.hover();
  await expect.poll(() => fetched(12)).toBe(1);
  // Page 2 is shown from what was fetched, even while the server is slow.
  const release = finds.hold();
  await next.click();
  await expect(findCard(page, "Waiting find 13")).toBeVisible({
    timeout: 1_000,
  });
  release();

  // Keyboard focus reaching Next does the same for page 3.
  await expect.poll(() => fetched(24)).toBe(0);
  await next.blur();
  await next.focus();
  await expect.poll(() => fetched(24)).toBe(1);
  await page.keyboard.press("Enter");
  await expect(findCard(page, "Waiting find 25")).toBeVisible({
    timeout: 1_000,
  });
  // On the last page Next is disabled and nothing further is fetched.
  await expect(next).toBeDisabled();
  expect(finds.requests.some((request) => request.offset >= 36)).toBe(false);
});

test("starting a search refreshes its status and the Tasks list, and leaves the finds and Home's count alone until the Task settles", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  const project = testInfo.project.name;
  await signIn(page);
  const fixture = await setUp(page, project);
  const seen: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET") seen.push(url.pathname);
    else seen.push(`${request.method()} ${url.pathname}`);
  });
  const count = (path: string, from = 0) =>
    seen.slice(from).filter((entry) => entry === path).length;
  const LIST = "/api/doujin/better-editions";
  const COUNT = "/api/doujin/better-editions/count";
  const panel = page.getByRole("tabpanel");

  // Home has read its count of waiting finds; Discover is opened in the app.
  await page.reload();
  await expect.poll(() => count(COUNT)).toBe(1);
  await navigate(page, "Discover");
  await page.getByRole("tab", { name: "Better editions", exact: true }).click();
  await panel
    .getByRole("group", { name: "Libraries to search for better editions" })
    .getByRole("button", { name: "E2E Doujinshi" })
    .click();
  await expect(panel.getByText("No search yet", { exact: true })).toBeVisible();
  const listed = count(LIST);
  expect(listed).toBeGreaterThan(0);

  await panel
    .getByRole("button", { name: "Find better editions", exact: true })
    .click();
  await expect(searchStatus(page)).toContainText(
    "Better Edition Search running"
  );
  const started = seen.indexOf("POST /api/doujin/better-editions/search");
  expect(started).toBeGreaterThanOrEqual(0);
  // The shared Tasks list supplies the new search immediately.
  expect(count("/api/doujin/better-editions/search", started)).toBe(0);
  await expect.poll(() => count("/api/jobs", started)).toBeGreaterThan(0);
  // Nothing new is stored yet, so the finds are not read again.
  expect(count(LIST)).toBe(listed);

  // Home still shows the count it read, without asking again.
  await navigate(page, "Home");
  await expect(
    page.getByRole("heading", { name: "Home", exact: true })
  ).toBeVisible();
  expect(count(COUNT)).toBe(1);

  // Once the Task settles, the count is read again.
  await page.request.post(`/api/__test/better-editions/${project}/release`);
  await expect.poll(() => count(COUNT), { timeout: 15_000 }).toBe(2);

  // And the finds list shows what the search stored.
  await navigate(page, "Discover");
  await expect(findCard(page, fixture.find.title)).toBeVisible({
    timeout: 15_000,
  });
});
