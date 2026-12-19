import { expect, test, type Page } from "@playwright/test";
import type { SeriesRow } from "../../src/lib/api/libraries";
import { recommendationSet } from "./fixtures";

/** Selecting many series at once, and unmatching them with visible progress. */

const MANGA = 7;

const series = (
  id: number,
  name: string,
  overrides: Partial<SeriesRow> = {}
): SeriesRow => ({
  id,
  name,
  libraryId: MANGA,
  status: "unmatched",
  cover: `/api/kavita/series/${id}/cover`,
  artists: [],
  tags: [],
  ...overrides,
});

const matched = (id: number, name: string) =>
  series(id, name, {
    status: "matched",
    providerId: "anilist",
    matchScore: 0.95,
    confirmed: true,
  });

/** `Book 01` … `Book NN`: zero-padded so the name sort keeps them in number order. */
const books = (count: number, make = series) =>
  Array.from({ length: count }, (_, i) =>
    make(100 + i, `Book ${String(i + 1).padStart(2, "0")}`)
  );

async function openShelf(page: Page, rows: SeriesRow[]) {
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({ json: recommendationSet() })
  );
  await page.route(`**/api/libraries/${MANGA}/override`, (route) =>
    route.fulfill({
      json: { libraryId: MANGA, priority: [], autoMatch: false },
    })
  );
  await page.route("**/api/kavita/status", (route) =>
    route.fulfill({ json: { configured: true, version: "0.9.0" } })
  );
  await page.route("**/api/kavita/libraries", (route) =>
    route.fulfill({
      json: [{ id: MANGA, name: "Manga", seriesCount: rows.length }],
    })
  );
  // Read on every request, so a test's changes to `rows` are what Kavita lists next.
  await page.route(`**/api/kavita/libraries/${MANGA}/series`, (route) =>
    route.fulfill({ json: rows })
  );
  // A 1×1 transparent GIF stands in for every Kavita cover.
  await page.route("**/api/kavita/series/*/cover", (route) =>
    route.fulfill({
      contentType: "image/gif",
      body: Buffer.from(
        "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
        "base64"
      ),
    })
  );
  await page.route("**/api/series/needs-review", (route) =>
    route.fulfill({ json: [] })
  );
  await page.goto("/");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Home", exact: true })
  ).toBeVisible();
  await page.goto(`/libraries/${MANGA}`);
  await page
    .getByRole("combobox", { name: "Sort series" })
    .selectOption("name");
  await page.getByRole("button", { name: "Select to merge" }).click();
}

const selectionBar = (page: Page) =>
  page.getByRole("region", { name: "Series selection" });
const selectedCount = (page: Page) =>
  selectionBar(page).getByRole("status").first();
const cardToggle = (page: Page, name: string) =>
  page
    .getByRole("button", { name: `Select ${name}`, exact: true })
    .or(page.getByRole("button", { name: `Deselect ${name}`, exact: true }));
const isSelected = (page: Page, name: string) =>
  cardToggle(page, name).getAttribute("aria-pressed");

test("Shift+click selects the range from the last toggled series across the filtered shelf", async ({
  page,
}) => {
  await openShelf(page, [
    ...books(6),
    series(200, "Book 03 sequel", { tags: [] }),
    series(201, "Unrelated"),
  ]);
  await page.getByLabel("Filter series, artists or tags").fill("Book 0");

  await cardToggle(page, "Book 02").click();
  await cardToggle(page, "Book 05").click({ modifiers: ["Shift"] });
  await expect(selectedCount(page)).toHaveText("5 selected");
  for (const name of [
    "Book 02",
    "Book 03",
    "Book 03 sequel",
    "Book 04",
    "Book 05",
  ])
    expect(await isSelected(page, name)).toBe("true");
  for (const name of ["Book 01", "Book 06"])
    expect(await isSelected(page, name)).toBe("false");

  // Shift+clicking a selected series deselects the range back to it.
  await cardToggle(page, "Book 03").click({ modifiers: ["Shift"] });
  await expect(selectedCount(page)).toHaveText("1 selected");
  expect(await isSelected(page, "Book 02")).toBe("true");
});

test("Select page and Select all matching select the visible page or every filtered series", async ({
  page,
}) => {
  await openShelf(page, [...books(45), series(300, "Another shelf entry")]);
  await page.getByLabel("Filter series, artists or tags").fill("Book");

  await selectionBar(page).getByRole("button", { name: "Select page" }).click();
  await expect(selectedCount(page)).toHaveText("40 selected");
  await selectionBar(page)
    .getByRole("button", { name: "Select all matching" })
    .click();
  await expect(selectedCount(page)).toHaveText("45 selected");
  await page.getByLabel("Filter series, artists or tags").fill("");
  await expect(cardToggle(page, "Another shelf entry")).toHaveAttribute(
    "aria-pressed",
    "false"
  );
});

test("the selection bar shows a few chips behind a +N more control, keeping removal and Clear", async ({
  page,
}) => {
  await openShelf(page, books(45));
  await selectionBar(page)
    .getByRole("button", { name: "Select all matching" })
    .click();
  await expect(selectedCount(page)).toHaveText("45 selected");

  const chips = selectionBar(page)
    .getByRole("list", { name: "Selected series" })
    .getByRole("listitem");
  await expect(chips).toHaveCount(12);
  await expect(selectionBar(page).locator("img")).toHaveCount(12);
  const more = selectionBar(page).getByRole("button", { name: "+33 more" });
  await expect(more).toHaveAttribute("aria-expanded", "false");

  await selectionBar(page)
    .getByRole("button", { name: "Remove Book 01 from selection" })
    .click();
  await expect(selectedCount(page)).toHaveText("44 selected");
  await expect(chips).toHaveCount(12);

  await selectionBar(page).getByRole("button", { name: "+32 more" }).click();
  await expect(chips).toHaveCount(44);
  await selectionBar(page).getByRole("button", { name: "Show fewer" }).click();
  await expect(chips).toHaveCount(12);

  await selectionBar(page)
    .getByRole("button", { name: /^Clear( selection)?$/ })
    .click();
  await expect(selectedCount(page)).toHaveText("0 selected");
  await expect(chips).toHaveCount(0);
});

test("a large series selection expands in batches without motion tracking", async ({
  page,
}) => {
  await openShelf(page, books(512));
  const bar = selectionBar(page);
  await bar.getByRole("button", { name: "Select all matching" }).click();
  await expect(selectedCount(page)).toHaveText("512 selected");
  await bar.getByRole("button", { name: "+500 more" }).click();
  const chips = bar.getByRole("listitem");
  await expect(chips).toHaveCount(50);
  await expect(bar.locator("[data-library-motion-id]")).toHaveCount(0);
  await bar.getByRole("button", { name: /Show more/ }).click();
  await expect(chips).toHaveCount(100);
  await bar.getByRole("button", { name: "Show fewer" }).click();
  await expect(chips).toHaveCount(12);
  await expect(selectedCount(page)).toHaveText("512 selected");
});

test("bulk unmatch shows live progress and keeps the failed series selected", async ({
  page,
}) => {
  const rows = books(6, matched);
  await openShelf(page, rows);
  const pending: (() => void)[] = [];
  await page.route("**/api/series/*/match", async (route) => {
    await new Promise<void>((resolve) => pending.push(resolve));
    const id = Number(route.request().url().split("/").at(-2));
    if (id === 103)
      return route.fulfill({ status: 500, json: { error: "Kavita refused" } });
    const at = rows.findIndex((row) => row.id === id);
    rows[at] = series(id, rows[at].name);
    return route.fulfill({ json: { ok: true, removed: true } });
  });
  await selectionBar(page)
    .getByRole("button", { name: "Select all matching" })
    .click();
  await selectionBar(page)
    .getByRole("button", { name: /^Unmatch( selected)?$/ })
    .click();
  const dialog = page.getByRole("alertdialog").or(page.getByRole("dialog"));
  await dialog.getByRole("button", { name: "Unmatch", exact: true }).click();

  const progress = dialog.getByRole("progressbar", {
    name: "Unmatch progress",
  });
  await expect(dialog.getByText("0 of 6 unmatched")).toBeVisible();
  await expect(progress).toHaveAttribute("aria-valuenow", "0");
  await expect.poll(() => pending.length).toBeGreaterThan(1);
  pending.splice(0, 2).forEach((release) => release());
  await expect(dialog.getByText("2 of 6 unmatched")).toBeVisible();
  await expect(progress).toHaveAttribute("aria-valuenow", "2");

  // Release the rest as they arrive.
  await expect
    .poll(() => {
      pending.splice(0).forEach((release) => release());
      return dialog.isVisible();
    })
    .toBe(false);
  await expect(
    page.getByText("Unmatched 5, 1 failed", { exact: true })
  ).toBeVisible();
  await expect(selectedCount(page)).toHaveText("1 selected");
  expect(await isSelected(page, "Book 04")).toBe("true");
  const card = (name: string) =>
    page
      .locator(`[data-library-motion-id^="shelf:"]`)
      .filter({ has: page.getByText(name, { exact: true }) });
  await expect(card("Book 01")).toContainText("Unmatched");
  await expect(card("Book 04")).toContainText("Matched");
});
