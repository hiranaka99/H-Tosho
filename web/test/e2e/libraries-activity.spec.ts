import { expect, test, type Locator, type Page } from "@playwright/test";
import type { Job } from "../../src/lib/api/jobs";
import type { SeriesRow } from "../../src/lib/api/libraries";
import { jobFixture, recommendationSet, seriesDetail } from "./fixtures";

/**
 * The Libraries activity banner follows background Tasks on the 2.5-second
 * Task poll. Those ticks must reach only the banner: the shelf and any open
 * dialog stay as they were.
 */

const unmatched = (id: number, name: string): SeriesRow => ({
  id,
  libraryId: 7,
  name,
  status: "unmatched",
  artists: [],
  tags: [],
});

const SHELF: SeriesRow[] = [
  unmatched(21, "Autumn Letters"),
  unmatched(22, "Blue Harbour"),
  unmatched(23, "Copper Lanterns"),
  unmatched(24, "Distant Bells"),
];

interface Server {
  /** The Task list the next poll returns. */
  jobs: (poll: number) => Job[];
  /** The shelf the next series fetch returns. */
  shelf: SeriesRow[];
  /** How many times the Task list was read. */
  polls: number;
  /** Whether a Task was queued from the page. */
  queued?: boolean;
}

async function open(page: Page, server: Server) {
  await page.route("**/api/kavita/status", (route) =>
    route.fulfill({ json: { configured: true, hasApiKey: true } })
  );
  await page.route("**/api/kavita/libraries", (route) =>
    route.fulfill({
      json: [{ id: 7, name: "Collection", seriesCount: server.shelf.length }],
    })
  );
  await page.route("**/api/kavita/libraries/7/series", (route) =>
    route.fulfill({ json: server.shelf })
  );
  await page.route("**/api/libraries/7/override", (route) =>
    route.fulfill({ json: { libraryId: 7, priority: [], autoMatch: false } })
  );
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({ json: recommendationSet() })
  );
  await page.route("**/api/jobs", (route) => {
    if (route.request().method() === "POST") {
      server.queued = true;
      return route.fulfill({ json: { id: 500 } });
    }
    server.polls++;
    return route.fulfill({ json: server.jobs(server.polls) });
  });
  await page.goto("/libraries/7");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Identify Autumn Letters", exact: true })
  ).toBeVisible();
}

/**
 * Which props object React last committed to an element. A component that
 * renders again hands its elements new props objects, so the stamp changes
 * exactly when the component rendering this element rendered again.
 */
function renderStamp(locator: Locator): Promise<number> {
  return locator.evaluate((element) => {
    const key = Object.keys(element).find((name) =>
      name.startsWith("__reactProps$")
    );
    if (!key) throw new Error("not rendered by React");
    const props: unknown = Reflect.get(element, key);
    const seen = ((window as { renderStamps?: unknown[] }).renderStamps ??= []);
    if (!seen.includes(props)) seen.push(props);
    return seen.indexOf(props);
  });
}

/**
 * Opens Identify on Autumn Letters and waits until it has loaded. Returns its
 * heading.
 */
async function openIdentify(page: Page): Promise<Locator> {
  await page.route("**/api/series/21", (route) =>
    route.fulfill({
      json: seriesDetail({
        series: { id: 21, libraryId: 7, name: "Autumn Letters" },
      }),
    })
  );
  await page.route("**/api/series/21/identify", (route) =>
    route.fulfill({
      json: {
        candidates: [],
        best: null,
        searchedProviders: ["anilist"],
        errors: {},
        matched: false,
      },
    })
  );
  await page.route("**/api/series/21/applied-cover", (route) =>
    route.fulfill({ json: { coverUrl: null, volumeCoverUrls: null } })
  );
  await page
    .getByRole("button", { name: "Identify Autumn Letters", exact: true })
    .click();
  const heading = page.getByRole("dialog").getByRole("heading", {
    name: "Identify “Autumn Letters”",
  });
  await expect(heading).toBeVisible();
  await page.waitForLoadState("networkidle");
  return heading;
}

const banner = (page: Page) =>
  page.getByRole("region", { name: "Library activity" });

test("Task progress ticks update the activity banner without re-rendering the shelf or the open Identify dialog", async ({
  page,
}) => {
  const server: Server = {
    shelf: SHELF,
    polls: 0,
    jobs: (poll) => [
      jobFixture({
        id: 400,
        type: "scan-new",
        payload: { libraryId: 7 },
        status: "running",
        progressCurrent: Math.min(poll, 99),
        progressTotal: 100,
      }),
    ],
  };
  await open(page, server);
  // CSS, not roles: the open dialog hides the page from the accessibility tree.
  const progress = page
    .locator('[aria-label="Library activity"]')
    .getByText(/^\d+\/100$/);
  await expect(progress).toBeVisible();

  const heading = await openIdentify(page);

  const grid = page.locator("[data-grid-cell]").first().locator("xpath=../..");
  const card = page.locator('[aria-label="Identify Blue Harbour"]');
  const before = {
    grid: await renderStamp(grid),
    card: await renderStamp(card),
    dialog: await renderStamp(heading),
  };

  // Two progress ticks reach the banner.
  for (let tick = 0; tick < 2; tick++) {
    const shown = await progress.textContent();
    await expect(progress).not.toHaveText(shown ?? "", { timeout: 8_000 });
  }

  expect({
    grid: await renderStamp(grid),
    card: await renderStamp(card),
    dialog: await renderStamp(heading),
  }).toEqual(before);
});

test("an open Identify dialog does not re-render when a Task starts on its library", async ({
  page,
}) => {
  const elsewhere = jobFixture({
    id: 410,
    type: "scan-new",
    payload: { libraryId: 8 },
    status: "running",
    progressCurrent: 1,
    progressTotal: 10,
  });
  let started = false;
  const server: Server = {
    shelf: SHELF,
    polls: 0,
    jobs: () =>
      started
        ? [
            elsewhere,
            jobFixture({
              id: 411,
              type: "scan-new",
              payload: { libraryId: 7 },
              status: "running",
              progressCurrent: 2,
              progressTotal: 10,
            }),
          ]
        : [elsewhere],
  };
  await open(page, server);
  const heading = await openIdentify(page);
  const before = await renderStamp(heading);

  started = true;
  await expect(
    page.locator('[aria-label="Library activity"]').getByText("2/10")
  ).toBeVisible({ timeout: 8_000 });

  expect(await renderStamp(heading)).toBe(before);
});

test("the activity banner counts active Tasks and links to them", async ({
  page,
}) => {
  const server: Server = {
    shelf: SHELF,
    polls: 0,
    jobs: () => [
      jobFixture({
        id: 401,
        type: "scan-new",
        payload: { libraryId: 7 },
        status: "running",
        progressCurrent: 3,
        progressTotal: 8,
      }),
      jobFixture({
        id: 402,
        type: "match-unmatched",
        payload: { libraryId: 7 },
        status: "queued",
      }),
    ],
  };
  await open(page, server);
  const activity = banner(page);
  await expect(activity.getByText("3/8", { exact: true })).toBeVisible();
  await expect(
    activity.getByRole("progressbar", { name: "Library task progress" })
  ).toBeVisible();
  await expect(
    activity.getByText("2 active tasks for this library", { exact: true })
  ).toBeVisible();
  await expect(
    activity.getByRole("link", { name: "View tasks", exact: true })
  ).toHaveAttribute("href", "/jobs?filter=active");
  // An active Task cannot be dismissed.
  await expect(
    activity.getByRole("button", { name: "Dismiss task result" })
  ).toHaveCount(0);
});

test("a settled match run summarises its outcome, flashes changed cards, jumps to filters and dismisses", async ({
  page,
}) => {
  // The first poll after queueing reports the run; the next has it settled
  // and the shelf rewritten by it.
  let runPolls = 0;
  const server: Server = {
    shelf: SHELF,
    polls: 0,
    jobs: () => {
      if (!server.queued) return [];
      runPolls++;
      if (runPolls === 2)
        server.shelf = [
          { ...SHELF[0], status: "matched", matchScore: 0.95, providerId: "x" },
          { ...SHELF[1], status: "matched", matchScore: 0.5, providerId: "x" },
          { ...SHELF[2], status: "failed", errorMessage: "No provider" },
          SHELF[3],
        ];
      const done = runPolls >= 2;
      return [
        jobFixture({
          id: 500,
          type: "match-unmatched",
          payload: { libraryId: 7 },
          status: done ? "completed" : "running",
          progressCurrent: done ? 4 : 1,
          progressTotal: 4,
        }),
      ];
    },
  };
  await open(page, server);
  await page
    .getByRole("button", { name: "Auto-match 4 unmatched", exact: true })
    .click();

  const activity = banner(page);
  await expect(activity.getByRole("status")).toHaveText(
    /Completed · 1 matched, 1 need review, 1 failed, 1 still unmatched$/,
    { timeout: 10_000 }
  );
  const cardOf = (name: string) =>
    page.locator("[data-library-motion-id]").filter({ hasText: name });
  await expect(cardOf("Autumn Letters")).toHaveClass(/library-card-changed/);
  await expect(cardOf("Blue Harbour")).toHaveClass(/library-card-changed/);
  await expect(cardOf("Copper Lanterns")).toHaveClass(/library-card-changed/);
  await expect(cardOf("Distant Bells")).not.toHaveClass(/library-card-changed/);
  // The flash is a moment, not a state.
  await expect(cardOf("Autumn Letters")).not.toHaveClass(
    /library-card-changed/,
    { timeout: 5_000 }
  );
  await expect(
    activity.getByRole("link", { name: "View task", exact: true })
  ).toHaveAttribute("href", "/jobs?job=500");

  await activity.getByRole("button", { name: "Review 1", exact: true }).click();
  await expect(
    page.getByRole("button", {
      name: "Needs review 1",
      exact: true,
      pressed: true,
    })
  ).toBeVisible();
  await expect(page.getByText("Blue Harbour", { exact: true })).toBeVisible();
  await expect(page.getByText("Autumn Letters", { exact: true })).toHaveCount(
    0
  );

  await activity
    .getByRole("button", { name: "Show 1 failed", exact: true })
    .click();
  await expect(
    page.getByText("Copper Lanterns", { exact: true })
  ).toBeVisible();
  await expect(page.getByText("Blue Harbour", { exact: true })).toHaveCount(0);

  await activity
    .getByRole("button", { name: "Dismiss task result", exact: true })
    .click();
  await expect(banner(page)).toHaveCount(0);
});

test("typing in the search re-renders only the cards whose matching tags changed", async ({
  page,
}) => {
  const tags = [
    ["Romance", "School"],
    ["Romance"],
    ["Drama", "Romantic"],
    ["Thriller"],
  ];
  await open(page, {
    shelf: SHELF.map((row, index) => ({ ...row, tags: tags[index] })),
    polls: 0,
    jobs: () => [],
  });
  const search = page.getByPlaceholder("Search series, artists or tags…");
  await search.fill("tag:r");
  const identify = (name: string) =>
    page.getByRole("button", { name: `Identify ${name}`, exact: true });
  await expect(identify("Distant Bells")).toBeVisible();
  const cards = ["Autumn Letters", "Blue Harbour", "Copper Lanterns"];
  const stamps = async () =>
    Object.fromEntries(
      await Promise.all(
        cards.map(async (name) => [name, await renderStamp(identify(name))])
      )
    );
  const before = await stamps();

  // "tag:ro" still matches Romance on the first two books, but only Romantic
  // on Copper Lanterns, and nothing on Distant Bells.
  await search.press("o");
  await expect(identify("Distant Bells")).toHaveCount(0);
  const after = await stamps();

  expect(after["Autumn Letters"]).toBe(before["Autumn Letters"]);
  expect(after["Blue Harbour"]).toBe(before["Blue Harbour"]);
  expect(after["Copper Lanterns"]).not.toBe(before["Copper Lanterns"]);
});
