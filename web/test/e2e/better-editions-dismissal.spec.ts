import { expect, test, type Page } from "@playwright/test";
import { downloaderSettings, recommendationSet } from "./fixtures";
import { authenticate } from "./auth";

/** A stored find as the list route returns it. */
const find = (n: number) => ({
  source: "hitomi",
  galleryId: String(5000 + n),
  title: `Find ${n} uncensored`,
  artists: ["E2E Artist"],
  language: "english",
  pageCount: 24,
  coverUrl: null,
  url: `https://hitomi.la/galleries/${5000 + n}.html`,
  // Newest first: find 1 is the newest.
  foundAt: new Date(Date.UTC(2026, 11, 1, 12, 0, 60 - n)).toISOString(),
  ownedCopies: [
    { title: `Owned copy ${n}`, source: "hitomi", galleryId: String(9000 + n) },
  ],
});
type Find = ReturnType<typeof find>;
const newestFirst = (a: Find, b: Find) => b.foundAt.localeCompare(a.foundAt);

/** A dismiss or restore request the stand-in server holds until the test answers it. */
interface Held {
  kind: "dismiss" | "restore";
  titles: string[];
  answer: (ok: boolean) => void;
}

/**
 * The Better Edition routes, answered from an in-memory list of finds so the
 * test decides when (and whether) each dismissal or restore succeeds.
 */
async function standInServer(page: Page, waiting: number, dismissed = 0) {
  const server = {
    waiting: Array.from({ length: waiting }, (_, i) => find(i + 1)),
    dismissed: Array.from({ length: dismissed }, (_, i) =>
      find(waiting + i + 1)
    ),
    held: [] as Held[],
    /** Requests for the search status, which dismissing never needs. */
    searchStatusReads: 0,
    countReads: 0,
  };
  await page.route(
    (url) => url.pathname === "/api/doujin/better-editions",
    (route) => {
      const params = new URL(route.request().url()).searchParams;
      const list =
        params.get("view") === "dismissed" ? server.dismissed : server.waiting;
      const offset = Number(params.get("offset"));
      const limit = Number(params.get("limit"));
      return route.fulfill({
        json: { items: list.slice(offset, offset + limit), total: list.length },
      });
    }
  );
  await page.route("**/api/doujin/better-editions/count", (route) => {
    server.countReads++;
    return route.fulfill({ json: { count: server.waiting.length } });
  });
  await page.route("**/api/doujin/better-editions/search", (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    server.searchStatusReads++;
    return route.fulfill({ json: null });
  });
  for (const kind of ["dismiss", "restore"] as const)
    await page.route(`**/api/doujin/better-editions/${kind}`, async (route) => {
      const { items } = route.request().postDataJSON() as {
        items: { source: string; galleryId: string }[];
      };
      const ids = new Set(items.map((item) => item.galleryId));
      const [from, to] =
        kind === "dismiss"
          ? [server.waiting, server.dismissed]
          : [server.dismissed, server.waiting];
      const titles = [...from, ...to]
        .filter((f) => ids.has(f.galleryId))
        .map((f) => f.title);
      const ok = await new Promise<boolean>((answer) =>
        server.held.push({ kind, titles, answer })
      );
      if (!ok)
        return route.fulfill({
          status: 500,
          json: { error: "The database is busy" },
        });
      for (const moved of from.filter((f) => ids.has(f.galleryId))) {
        from.splice(from.indexOf(moved), 1);
        to.push(moved);
      }
      to.splice(0, to.length, ...to.toSorted(newestFirst));
      return route.fulfill({ json: { ok: true } });
    });
  /** The held request for a find, once the browser has sent it. */
  const request = async (kind: Held["kind"], n: number) => {
    const title = find(n).title;
    const pick = () =>
      server.held.find(
        (held) => held.kind === kind && held.titles.includes(title)
      );
    await expect.poll(() => Boolean(pick())).toBe(true);
    const held = pick()!;
    server.held.splice(server.held.indexOf(held), 1);
    return held;
  };
  return { server, request };
}

const panel = (page: Page) => page.getByRole("tabpanel");
const card = (page: Page, n: number) =>
  panel(page)
    .getByRole("article")
    .filter({ hasText: find(n).title });
const dismissButton = (page: Page, n: number) =>
  card(page, n).getByRole("button", { name: `Dismiss ${find(n).title}` });
const restoreButton = (page: Page, n: number) =>
  card(page, n).getByRole("button", { name: `Restore ${find(n).title}` });
const heading = (page: Page) => panel(page).getByRole("heading", { level: 2 });
const undoNotice = (page: Page, n: number) =>
  page
    .getByRole("status")
    .filter({ hasText: `“${find(n).title}” moved to Dismissed.` });

test.beforeEach(async ({ page }) => {
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({ json: recommendationSet() })
  );
  await page.route("**/api/settings/downloader", (route) =>
    route.fulfill({ json: downloaderSettings() })
  );
});

test("a dismissal takes the card off the page and lowers the totals before the server answers, focus moves to the next find, and the page refills once it settles", async ({
  page,
}) => {
  const { server, request } = await standInServer(page, 13);
  await authenticate(page);
  await page.goto("/");
  // Home says how many finds wait; its link opens the tab in the same session.
  const homeCount = page.getByRole("link", {
    name: /13 better editions waiting/,
  });
  await expect(homeCount.filter({ visible: true }).first()).toBeVisible();
  await homeCount.filter({ visible: true }).first().click();
  await expect(card(page, 1)).toBeVisible();
  await expect(panel(page).getByRole("article")).toHaveCount(12);
  await expect(heading(page)).toHaveText("13 better editions waiting");
  const statusReads = server.searchStatusReads;

  // Dismiss find 2 from the keyboard; the server has not answered yet.
  await dismissButton(page, 2).focus();
  await page.keyboard.press("Enter");
  const dismissal = await request("dismiss", 2);
  await expect(card(page, 2)).toHaveCount(0);
  await expect(heading(page)).toHaveText("12 better editions waiting");
  await expect(panel(page).getByRole("article")).toHaveCount(11);
  // Focus moves to the find that took its place.
  await expect(dismissButton(page, 3)).toBeFocused();
  // Undo is offered at once.
  await expect(
    undoNotice(page, 2).getByRole("button", { name: "Undo" })
  ).toBeVisible();

  // Once it settles, the page refills from the next page's first find.
  dismissal.answer(true);
  await expect(card(page, 13)).toBeVisible();
  await expect(panel(page).getByRole("article")).toHaveCount(12);
  await expect(heading(page)).toHaveText("12 better editions waiting");
  await expect(dismissButton(page, 3)).toBeFocused();
  // The search status is not read again for a dismissal.
  expect(server.searchStatusReads).toBe(statusReads);

  // Home's waiting count agrees, without a reload.
  await page.goBack();
  await expect(
    page
      .getByRole("link", { name: /12 better editions waiting/ })
      .filter({ visible: true })
      .first()
  ).toBeVisible();
});

test("Undo during the dismissal request returns the card at once, and the find ends up waiting", async ({
  page,
}) => {
  const { server, request } = await standInServer(page, 3);
  await authenticate(page);
  await page.goto("/downloader?tab=better-editions");
  await expect(heading(page)).toHaveText("3 better editions waiting");

  await dismissButton(page, 2).click();
  const dismissal = await request("dismiss", 2);
  await expect(card(page, 2)).toHaveCount(0);
  await expect(heading(page)).toHaveText("2 better editions waiting");

  // Undo while the dismissal is still on its way: the card is back in its place.
  await undoNotice(page, 2).getByRole("button", { name: "Undo" }).click();
  await expect(card(page, 2)).toBeVisible();
  await expect(heading(page)).toHaveText("3 better editions waiting");
  await expect(
    panel(page)
      .getByRole("article")
      .nth(1)
      .filter({ hasText: find(2).title })
  ).toBeVisible();
  // The restore waits for the dismissal, so the server sees them in order.
  await page.waitForTimeout(200);
  expect(server.held.filter((held) => held.kind === "restore")).toEqual([]);

  dismissal.answer(true);
  const restore = await request("restore", 2);
  await expect(card(page, 2)).toBeVisible();
  restore.answer(true);

  await expect.poll(() => server.waiting.length).toBe(3);
  await expect(card(page, 2)).toBeVisible();
  await expect(dismissButton(page, 2)).toBeEnabled();
  await expect(heading(page)).toHaveText("3 better editions waiting");
  await expect(page.getByText("Could not", { exact: false })).toHaveCount(0);
});

test("when one of two overlapping dismissals fails, only that card comes back and the other stays dismissed", async ({
  page,
}) => {
  const { server, request } = await standInServer(page, 4);
  await authenticate(page);
  await page.goto("/downloader?tab=better-editions");
  await expect(heading(page)).toHaveText("4 better editions waiting");

  await dismissButton(page, 1).click();
  const first = await request("dismiss", 1);
  await dismissButton(page, 3).click();
  const second = await request("dismiss", 3);
  await expect(card(page, 1)).toHaveCount(0);
  await expect(card(page, 3)).toHaveCount(0);
  await expect(heading(page)).toHaveText("2 better editions waiting");

  // The second succeeds first; the first then fails.
  second.answer(true);
  await expect(card(page, 3)).toHaveCount(0);
  first.answer(false);
  await expect(
    page.getByRole("alert").filter({ hasText: "Could not dismiss the find" })
  ).toBeVisible();
  await expect(card(page, 1)).toBeVisible();
  await expect(card(page, 3)).toHaveCount(0);
  await expect(heading(page)).toHaveText("3 better editions waiting");

  // Reconciled with the server: the same cards.
  await expect
    .poll(() => server.dismissed.map((f) => f.title))
    .toEqual([find(3).title]);
  await page.reload();
  await expect(heading(page)).toHaveText("3 better editions waiting");
  await expect(card(page, 1)).toBeVisible();
  await expect(card(page, 3)).toHaveCount(0);
});

test("a restore from Dismissed leaves the page at once and moves focus on; a failed restore puts the card back", async ({
  page,
}) => {
  const { server, request } = await standInServer(page, 1, 3);
  await authenticate(page);
  await page.goto("/downloader?tab=better-editions");
  const dismissedFilter = panel(page)
    .getByRole("radiogroup", { name: "Finds shown" })
    .getByRole("radio", { name: "Dismissed", exact: true });
  await dismissedFilter.click();
  await expect(heading(page)).toHaveText("3 dismissed");
  const statusReads = server.searchStatusReads;

  // Find 2 is the first dismissed find; restoring it moves focus to the next one.
  await restoreButton(page, 2).focus();
  await page.keyboard.press("Enter");
  const restore = await request("restore", 2);
  await expect(card(page, 2)).toHaveCount(0);
  await expect(heading(page)).toHaveText("2 dismissed");
  await expect(restoreButton(page, 3)).toBeFocused();
  restore.answer(true);
  await expect.poll(() => server.waiting.length).toBe(2);
  await expect(card(page, 2)).toHaveCount(0);
  await expect(heading(page)).toHaveText("2 dismissed");

  // A restore that fails returns the card to the Dismissed page.
  await restoreButton(page, 4).click();
  const failing = await request("restore", 4);
  await expect(card(page, 4)).toHaveCount(0);
  await expect(heading(page)).toHaveText("1 dismissed");
  failing.answer(false);
  await expect(
    page.getByRole("alert").filter({ hasText: "Could not restore the find" })
  ).toBeVisible();
  await expect(card(page, 4)).toBeVisible();
  await expect(heading(page)).toHaveText("2 dismissed");
  expect(server.searchStatusReads).toBe(statusReads);
});

test("dismissing the only find moves focus to the filter, and restoring it empties Dismissed", async ({
  page,
}) => {
  const { request } = await standInServer(page, 1);
  await authenticate(page);
  await page.goto("/downloader?tab=better-editions");
  const waiting = panel(page).getByRole("radio", { name: "Waiting" });

  await dismissButton(page, 1).focus();
  await page.keyboard.press("Enter");
  await expect(card(page, 1)).toHaveCount(0);
  await expect(waiting).toBeFocused();
  (await request("dismiss", 1)).answer(true);

  await panel(page).getByRole("radio", { name: "Dismissed" }).click();
  await restoreButton(page, 1).click();
  (await request("restore", 1)).answer(true);
  await expect(
    panel(page).getByText("No dismissed finds", { exact: true })
  ).toBeVisible();
});
