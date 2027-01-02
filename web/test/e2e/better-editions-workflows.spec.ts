import { expect, type Page, type Route } from "@playwright/test";
import { test } from "./webApp";
import { acceptEnqueuesAfterReview } from "./enqueue";
import { downloaderSettings } from "./fixtures";
import { authenticate } from "./auth";
import { removeAccount, saveAccount } from "./ehentaiAccount";
import { requestsSettled } from "./libraryPage";
import { expectNoSidewaysScroll } from "./overflow";

test.beforeEach(async ({ page }) => {
  await page.route("**/api/settings/downloader", (route) =>
    route.fulfill({ json: downloaderSettings() })
  );
});

/** A stored find as the list route returns it. */
const dismissalFind = (n: number) => ({
  source: "hitomi",
  galleryId: String(5000 + n),
  title: `Find ${n} uncensored`,
  artists: ["E2E Artist"],
  language: "english",
  pageCount: 24,
  coverUrl: null,
  url: `https://hitomi.la/galleries/${5000 + n}.html`,
  foundAt: new Date(Date.UTC(2026, 11, 1, 12, 0, 60 - n)).toISOString(),
  ownedCopies: [
    {
      title: `Owned copy ${n}`,
      source: "hitomi",
      galleryId: String(9000 + n),
    },
  ],
});
type DismissalFind = ReturnType<typeof dismissalFind>;
const newestFirst = (a: DismissalFind, b: DismissalFind) =>
  b.foundAt.localeCompare(a.foundAt);

const panel = (page: Page) => page.getByRole("tabpanel");
const heading = (page: Page) => panel(page).getByRole("heading", { level: 2 });
const chip = (page: Page, name: string) =>
  panel(page)
    .getByRole("group", { name: "Libraries to search for better editions" })
    .getByRole("button", { name, exact: true });

// ---------------------------------------------------------------------------
// Optimistic dismissal, undo, and restore
// ---------------------------------------------------------------------------

test.describe("better edition dismissal", () => {
  const find = dismissalFind;

  interface Held {
    kind: "dismiss" | "restore";
    titles: string[];
    answer: (ok: boolean) => void;
  }

  async function standInServer(page: Page, waiting: number, dismissed = 0) {
    const server = {
      waiting: Array.from({ length: waiting }, (_, i) => find(i + 1)),
      dismissed: Array.from({ length: dismissed }, (_, i) =>
        find(waiting + i + 1)
      ),
      held: [] as Held[],
      countReads: 0,
    };
    await page.route(
      (url) => url.pathname === "/api/doujin/better-editions",
      (route) => {
        const params = new URL(route.request().url()).searchParams;
        const list =
          params.get("view") === "dismissed"
            ? server.dismissed
            : server.waiting;
        const offset = Number(params.get("offset"));
        const limit = Number(params.get("limit"));
        return route.fulfill({
          json: {
            items: list.slice(offset, offset + limit),
            total: list.length,
          },
        });
      }
    );
    await page.route("**/api/doujin/better-editions/count", (route) => {
      server.countReads++;
      return route.fulfill({ json: { count: server.waiting.length } });
    });
    await page.route("**/api/jobs", (route) => route.fulfill({ json: [] }));
    for (const kind of ["dismiss", "restore"] as const)
      await page.route(
        `**/api/doujin/better-editions/${kind}`,
        async (route) => {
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
        }
      );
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

  const card = (page: Page, n: number) =>
    panel(page)
      .getByRole("article")
      .filter({ hasText: find(n).title });
  const dismissButton = (page: Page, n: number) =>
    card(page, n).getByRole("button", { name: `Dismiss ${find(n).title}` });
  const restoreButton = (page: Page, n: number) =>
    card(page, n).getByRole("button", { name: `Restore ${find(n).title}` });
  const undoNotice = (page: Page, n: number) =>
    page
      .getByRole("status")
      .filter({ hasText: `“${find(n).title}” moved to Dismissed.` });

  test("a dismissal takes the card off the page and lowers the totals before the server answers, focus moves to the next find, and the page refills once it settles", async ({
    page,
  }) => {
    const { request } = await standInServer(page, 13);
    await authenticate(page);
    await page.goto("/");
    const homeCount = page.getByRole("link", {
      name: /13 better editions waiting/,
    });
    await expect(homeCount.filter({ visible: true }).first()).toBeVisible();
    await homeCount.filter({ visible: true }).first().click();
    await expect(card(page, 1)).toBeVisible();
    await expect(panel(page).getByRole("article")).toHaveCount(12);
    await expect(heading(page)).toHaveText("13 better editions waiting");

    await dismissButton(page, 2).focus();
    await page.keyboard.press("Enter");
    const dismissal = await request("dismiss", 2);
    await expect(card(page, 2)).toHaveCount(0);
    await expect(heading(page)).toHaveText("12 better editions waiting");
    await expect(panel(page).getByRole("article")).toHaveCount(11);
    await expect(dismissButton(page, 3)).toBeFocused();
    await expect(
      undoNotice(page, 2).getByRole("button", { name: "Undo" })
    ).toBeVisible();

    dismissal.answer(true);
    await expect(card(page, 13)).toBeVisible();
    await expect(panel(page).getByRole("article")).toHaveCount(12);
    await expect(heading(page)).toHaveText("12 better editions waiting");
    await expect(dismissButton(page, 3)).toBeFocused();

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
    await requestsSettled(page);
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

    second.answer(true);
    await expect(card(page, 3)).toHaveCount(0);
    first.answer(false);
    await expect(
      page.getByRole("alert").filter({ hasText: "Could not dismiss the find" })
    ).toBeVisible();
    await expect(card(page, 1)).toBeVisible();
    await expect(card(page, 3)).toHaveCount(0);
    await expect(heading(page)).toHaveText("3 better editions waiting");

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
});

// ---------------------------------------------------------------------------
// E-Hentai integration (shared server fixture, serial)
// ---------------------------------------------------------------------------

test.describe.serial("better edition e-hentai", () => {
  const NOTE =
    "E-Hentai limits how fast H-Tosho can send requests. A Better Edition Search shares that limit with downloads, searches and Following, so those are slower while it runs.";

  interface Fixture {
    libraryId: number;
    series: { ownedTitle: string };
    find: { title: string };
    ehentaiFind: {
      source: string;
      galleryId: string;
      title: string;
      url: string;
    };
  }

  test.afterEach(async ({ page }, testInfo) => {
    const cleanup = await page.request.delete(
      `/api/__test/better-editions/${testInfo.project.name}`
    );
    expect(cleanup.ok()).toBeTruthy();
    await removeAccount(page);
  });

  test("with an E-Hentai account saved, the tab notes the shared request limit, and an E-Hentai find downloads by its own link", async ({
    page,
  }, testInfo) => {
    test.setTimeout(60_000);
    const project = testInfo.project.name;
    await authenticate(page);
    const setUp = await page.request.post(
      `/api/__test/better-editions/${project}`
    );
    expect(setUp.ok()).toBeTruthy();
    const fixture: Fixture = await setUp.json();
    const tab = panel(page);
    const library = chip(page, "E2E Doujinshi");
    const find = tab.getByRole("button", {
      name: "Find better editions",
      exact: true,
    });

    const account = page.waitForResponse("**/api/settings/ehentai");
    await page.goto("/downloader?tab=better-editions");
    await account;
    await expect(library).toBeVisible();
    await expect(tab.getByText(NOTE, { exact: true })).toHaveCount(0);

    await saveAccount(page);
    await page.reload();
    await expect(tab.getByText(NOTE, { exact: true })).toBeVisible();
    await library.click();
    await expect(find).toBeEnabled();
    await expect(find).toHaveAccessibleDescription(
      /A Better Edition Search shares that limit with downloads, searches and Following/
    );
    // Verify the note fits both desktop and phone widths without sideways scroll.
    await expectNoSidewaysScroll(page.locator("html"));
    await page.setViewportSize({ width: 390, height: 844 });
    await expectNoSidewaysScroll(page.locator("html"));
    await page.setViewportSize({ width: 1280, height: 720 });

    await find.click();
    const status = tab.getByRole("status", { name: "Better Edition Search" });
    await expect(status).toContainText("Better Edition Search running");
    await expect(
      status.getByRole("listitem").filter({ hasText: "E-Hentai" })
    ).toContainText("2 of 2 artists, done");
    await page.request.post(`/api/__test/better-editions/${project}/release`);
    const card = tab
      .getByRole("article")
      .filter({ hasText: fixture.ehentaiFind.title });
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(
      card.getByText(`Improves on ${fixture.series.ownedTitle}`, {
        exact: true,
      })
    ).toBeVisible();
    await expect(
      tab.getByRole("article").filter({ hasText: fixture.find.title })
    ).toBeVisible();

    const sent = await acceptEnqueuesAfterReview(page, 4200);
    await card
      .getByRole("button", { name: `Download ${fixture.ehentaiFind.title}` })
      .click();
    const review = page.getByRole("dialog");
    await expect(
      review.getByRole("heading", { name: "Better edition available" })
    ).toBeVisible();
    await review
      .getByRole("button", { name: "Download better edition", exact: true })
      .click();
    await expect.poll(() => sent.length).toBe(2);
    expect(fixture.ehentaiFind.url).toMatch(/^https:\/\/exhentai\.org\/g\//);
    expect(sent[1]).toMatchObject({
      source: "ehentai",
      galleryId: fixture.ehentaiFind.galleryId,
      url: fixture.ehentaiFind.url,
      allowDuplicate: true,
    });
  });
});

// ---------------------------------------------------------------------------
// Library selection persistence (shared server fixture, serial)
// ---------------------------------------------------------------------------

test.describe.serial("better edition library selection", () => {
  const LIBRARIES = [
    { id: 91, name: "E2E Doujinshi" },
    { id: 92, name: "E2E Anthologies" },
    { id: 93, name: "E2E Artbooks" },
  ];
  const DELETED_LIBRARY = 404;

  async function setUpLibraries(page: Page, project: string) {
    const response = await page.request.post(
      `/api/__test/better-editions/${project}`
    );
    expect(response.ok()).toBeTruthy();
    await page.route("**/api/kavita/libraries", (route) =>
      route.fulfill({ json: LIBRARIES })
    );
    const saves: { libraryIds: number[]; route: Route }[] = [];
    await page.route("**/api/doujin/better-editions/libraries", (route) => {
      if (route.request().method() === "PUT")
        saves.push({
          libraryIds: route.request().postDataJSON().libraryIds,
          route,
        });
      else void route.fallback();
    });
    return saves;
  }

  test.afterEach(async ({ page }, testInfo) => {
    const cleanup = await page.request.delete(
      `/api/__test/better-editions/${testInfo.project.name}`
    );
    expect(cleanup.ok()).toBeTruthy();
  });

  test("library chips answer every click at once while saves are slow, a search uses what is ticked, and the latest choice is saved", async ({
    page,
  }, testInfo) => {
    test.setTimeout(60_000);
    await authenticate(page);
    const saves = await setUpLibraries(page, testInfo.project.name);
    const earlier = await page.request.put(
      "/api/doujin/better-editions/libraries",
      { data: { libraryIds: [DELETED_LIBRARY] } }
    );
    expect(earlier.ok()).toBeTruthy();
    const doujinshi = chip(page, "E2E Doujinshi");
    const anthologies = chip(page, "E2E Anthologies");
    const artbooks = chip(page, "E2E Artbooks");

    await page.goto("/downloader?tab=better-editions");
    await expect(doujinshi).toHaveAttribute("aria-pressed", "false");

    await doujinshi.click();
    await expect(doujinshi).toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => saves.length).toBe(1);
    await expect(anthologies).toBeEnabled();
    await anthologies.click();
    await expect(anthologies).toHaveAttribute("aria-pressed", "true");
    for (const pressed of ["true", "false", "true", "false"]) {
      await artbooks.click();
      await expect(artbooks).toHaveAttribute("aria-pressed", pressed);
    }
    await expect(doujinshi).toHaveAttribute("aria-pressed", "true");
    expect(saves.map((save) => save.libraryIds)).toEqual([[91]]);

    const started = page.waitForRequest(
      (request) =>
        request.method() === "POST" &&
        request.url().endsWith("/api/doujin/better-editions/search")
    );
    await page.route("**/api/doujin/better-editions/search", (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 202, json: { id: 999_999 } })
        : route.fallback()
    );
    await page
      .getByRole("tabpanel")
      .getByRole("button", { name: "Find better editions", exact: true })
      .click();
    expect((await started).postDataJSON()).toEqual({ libraryIds: [91, 92] });

    await saves[0].route.continue();
    await expect.poll(() => saves.length).toBe(2);
    await expect(anthologies).toHaveAttribute("aria-pressed", "true");
    await expect(artbooks).toHaveAttribute("aria-pressed", "false");
    expect(saves[1].libraryIds).toEqual([91, 92]);
    await saves[1].route.continue();
    await expect
      .poll(async () =>
        (
          await (
            await page.request.get("/api/doujin/better-editions/libraries")
          ).json()
        ).libraryIds.toSorted((a: number, b: number) => a - b)
      )
      .toEqual([91, 92]);
    expect(saves).toHaveLength(2);

    await page.reload();
    await expect(doujinshi).toHaveAttribute("aria-pressed", "true");
    await expect(anthologies).toHaveAttribute("aria-pressed", "true");
    await expect(artbooks).toHaveAttribute("aria-pressed", "false");
  });

  test("a failed save says so and undoes its tick", async ({
    page,
  }, testInfo) => {
    test.setTimeout(60_000);
    await authenticate(page);
    const saves = await setUpLibraries(page, testInfo.project.name);
    const doujinshi = chip(page, "E2E Doujinshi");

    await page.goto("/downloader?tab=better-editions");
    await doujinshi.click();
    await expect.poll(() => saves.length).toBe(1);

    await saves[0].route.fulfill({
      status: 500,
      json: { error: "The database is busy" },
    });
    await expect(
      page.getByText("Could not save the libraries to search", { exact: true })
    ).toBeVisible();
    await expect(doujinshi).toHaveAttribute("aria-pressed", "false");
  });
});
