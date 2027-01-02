import { expect, type Page, type Route } from "@playwright/test";
import { test } from "./webApp";
import type { NotificationSettings } from "../../../server/src/contracts/notifications";
import type {
  WatchedGalleryFeed,
  WatchedNewGallery,
  WatchedSearch,
} from "../../../server/src/contracts/following";
import { E2E_ORIGIN } from "../e2ePort.ts";
import { authenticate } from "./auth";
import { removeAccount, saveAccount } from "./ehentaiAccount";
import { downloaderSettings } from "./fixtures";
import {
  chooseWatchAction,
  openAddWatch,
  openWatches,
  watchMenu,
} from "./watchesView";

async function cardTitles(page: Page) {
  const labels = await page
    .locator("[data-feed-card] [data-review-action]")
    .evaluateAll((buttons) =>
      buttons.map((button) => button.getAttribute("aria-label") ?? "")
    );
  return labels.map((label) => label.replace(/^Dismiss /, ""));
}

const dismissButton = (page: Page, n: number) =>
  page.getByRole("button", {
    name: `Dismiss Triage find #${String(n).padStart(2, "0")}`,
    exact: true,
  });

async function runFixtureCheck(page: Page, id: number) {
  const response = await page.request.post("/api/watched-searches/check", {
    data: { watchIds: [id] },
  });
  expect(response.status()).toBe(202);
  const { id: jobId } = await response.json();
  await expect
    .poll(
      async () =>
        (await (await page.request.get(`/api/jobs/${jobId}`)).json()).job.status
    )
    .toBe("completed");
  await page.reload();
  await openWatches(page);
  return jobId as number;
}

async function listWatches(page: Page): Promise<WatchedSearch[]> {
  const response = await page.request.get("/api/watched-searches");
  expect(response.ok()).toBeTruthy();
  return response.json();
}

// ---------------------------------------------------------------------------
// Optimistic Inbox dismiss, undo, and rollback
// ---------------------------------------------------------------------------

test.describe("following optimistic dismiss", () => {
  const FINDS = Array.from({ length: 30 }, (_, i): WatchedNewGallery => ({
    source: "hitomi",
    galleryId: `find-${i}`,
    title: `Triage find #${String(i).padStart(2, "0")}`,
    query: "artist:triage",
    watchLabel: "artist:triage",
    watchRemoved: false,
    foundAt: "2026-12-01T00:00:00Z",
    searchId: 1,
    artists: [],
    reviewedAt: null,
  }));

  function feedServer() {
    const reviewed = new Set<string>();
    const feed = (url: URL): WatchedGalleryFeed => {
      const history = url.searchParams.get("view") === "history";
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? 12);
      const all = FINDS.map((find) => ({
        ...find,
        reviewedAt: reviewed.has(find.galleryId)
          ? "2026-12-02T00:00:00Z"
          : null,
      }));
      const listed = history ? all : all.filter((find) => !find.reviewedAt);
      const inboxCount = all.filter((find) => !find.reviewedAt).length;
      return {
        items: listed.slice(offset, offset + limit),
        total: listed.length,
        inboxCount,
        historyCount: all.length,
        watches: [],
      };
    };
    const reviews: {
      body: { items: { galleryId: string }[]; reviewed: boolean };
      answer: (ok: boolean) => Promise<void>;
    }[] = [];
    let taken = 0;
    const nextReview = async () => {
      const index = taken++;
      await expect.poll(() => reviews.length).toBeGreaterThan(index);
      return reviews[index];
    };
    return {
      feed,
      reviews,
      nextReview,
      handleReview: async (route: Route) => {
        const body = route.request().postDataJSON() as {
          items: { galleryId: string }[];
          reviewed: boolean;
        };
        await new Promise<void>((resolve) => {
          reviews.push({
            body,
            answer: async (ok) => {
              if (ok)
                for (const item of body.items)
                  if (body.reviewed) reviewed.add(item.galleryId);
                  else reviewed.delete(item.galleryId);
              await route.fulfill(
                ok
                  ? { json: { ok: true } }
                  : { status: 500, json: { error: "Review store unavailable" } }
              );
              resolve();
            },
          });
        });
      },
    };
  }

  test("Following Inbox dismisses, undoes and rolls back before the server answers", async ({
    page,
  }) => {
    await authenticate(page);
    const server = feedServer();
    const history = Promise.withResolvers<void>();
    await page.route(
      (url) => url.pathname === "/api/watched-searches/feed",
      async (route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.get("view") === "history") await history.promise;
        await route.fulfill({ json: server.feed(url) });
      }
    );
    await page.route(
      (url) => url.pathname === "/api/watched-searches/review",
      server.handleReview
    );

    await page.goto("/downloader?tab=watched");
    const inboxView = page.getByRole("radio", { name: /^Inbox/ });
    const followingTab = page.getByRole("tab", { name: /^Following/ });
    await expect(inboxView).toHaveText("Inbox (30)");
    await expect(followingTab).toHaveText("Following (30)");
    await expect(dismissButton(page, 11)).toBeVisible();
    const pager = page.getByRole("navigation", { name: "Pages" });

    await dismissButton(page, 3).focus();
    await page.keyboard.press("d");
    const dismissal = await server.nextReview();
    expect(dismissal.body).toMatchObject({
      reviewed: true,
      items: [{ galleryId: "find-3" }],
    });
    await expect(dismissButton(page, 3)).toHaveCount(0);
    await expect(inboxView).toHaveText("Inbox (29)");
    await expect(followingTab).toHaveText("Following (29)");
    await expect(dismissButton(page, 4)).toBeFocused();
    await expect(dismissButton(page, 12)).toBeVisible();
    const undo = page.getByRole("button", { name: "Undo", exact: true });
    await expect(undo).toBeVisible();

    await undo.click();
    await expect(dismissButton(page, 3)).toBeVisible();
    await expect(inboxView).toHaveText("Inbox (30)");
    expect((await cardTitles(page)).slice(0, 5)).toEqual([
      "Triage find #00",
      "Triage find #01",
      "Triage find #02",
      "Triage find #03",
      "Triage find #04",
    ]);
    await expect(dismissButton(page, 12)).toHaveCount(0);
    await dismissal.answer(true);
    const restore = await server.nextReview();
    expect(restore.body).toMatchObject({
      reviewed: false,
      items: [{ galleryId: "find-3" }],
    });
    await restore.answer(true);
    await expect(inboxView).toHaveText("Inbox (30)");
    await expect(dismissButton(page, 3)).toBeVisible();

    await dismissButton(page, 5).click();
    const failing = await server.nextReview();
    await expect(dismissButton(page, 5)).toHaveCount(0);
    await expect(inboxView).toHaveText("Inbox (29)");
    await expect(dismissButton(page, 6)).toBeFocused();
    await failing.answer(false);
    await expect(page.getByText("Could not update Inbox")).toBeVisible();
    await expect(dismissButton(page, 5)).toBeFocused();
    await expect(inboxView).toHaveText("Inbox (30)");
    await expect(followingTab).toHaveText("Following (30)");

    await dismissButton(page, 11).click();
    const last = await server.nextReview();
    await expect(dismissButton(page, 11)).toHaveCount(0);
    await expect(dismissButton(page, 12)).toBeFocused();
    if (await pager.getByRole("combobox").isVisible())
      await pager.getByRole("combobox").selectOption("2");
    else await pager.getByRole("button", { name: "2", exact: true }).click();
    await expect(dismissButton(page, 13)).toBeVisible();
    await expect(dismissButton(page, 12)).toHaveCount(0);
    await expect(dismissButton(page, 11)).toHaveCount(0);
    if (await pager.getByRole("combobox").isVisible())
      await pager.getByRole("combobox").selectOption("1");
    else await pager.getByRole("button", { name: "1", exact: true }).click();
    await expect(dismissButton(page, 12)).toBeVisible();
    await expect(dismissButton(page, 11)).toHaveCount(0);
    await last.answer(true);
    await expect(inboxView).toHaveText("Inbox (29)");
    await expect(dismissButton(page, 11)).toHaveCount(0);

    await page.getByRole("radio", { name: /^All finds/ }).click();
    await expect(page.getByRole("radio", { name: /^All finds/ })).toBeChecked();
    await expect(dismissButton(page, 12)).toBeVisible();
    await expect(page.getByLabel("Loading discoveries")).toHaveCount(0);
    history.resolve();
    await expect(
      page.getByText("Triage find #11", { exact: true })
    ).toBeVisible();
  });
});

// ---------------------------------------------------------------------------
// Discord notifications, E-Hentai watches, and per-provider find links (serial)
// ---------------------------------------------------------------------------

test.describe.serial("following discord notifications", () => {
  let originalSettings: NotificationSettings | undefined;
  test.afterEach(async ({ page }, testInfo) => {
    await page.request.delete(`/api/__test/discord/${testInfo.project.name}`);
    if (originalSettings) {
      const current = (await (await page.request.get("/api/settings")).json())
        .notifications;
      expect(
        (
          await page.request.put("/api/settings/notifications", {
            data: {
              notifications: originalSettings,
              expectedRevision: current.revision,
            },
          })
        ).ok()
      ).toBeTruthy();
      originalSettings = undefined;
    }
  });

  test("a new find is posted to Discord once, and its Task says so", async ({
    page,
  }, testInfo) => {
    test.setTimeout(90_000);
    const project = testInfo.project.name,
      query = `artist:e2e-discord-${project}`;
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/api/downloads/library-matches", (route) =>
      route.fulfill({ json: { reports: [], warnings: [] } })
    );
    await authenticate(page);
    originalSettings = (await (await page.request.get("/api/settings")).json())
      .notifications;
    expect(
      (
        await page.request.put("/api/settings/notifications", {
          data: {
            notifications: {
              ...originalSettings,
              discord: {
                enabled: true,
                webhookUrl: `${E2E_ORIGIN}/__fixture/discord/${project}`,
              },
            },
            expectedRevision: originalSettings!.revision,
          },
        })
      ).ok()
    ).toBeTruthy();

    const added = await page.request.post("/api/watched-searches", {
      data: { source: "hitomi", query },
    });
    const watch = (await added.json()) as WatchedSearch;
    await page.goto("/downloader?tab=watched");
    await openWatches(page);
    const row = page.locator(`[data-watched-search-id="${watch.id}"]`);
    await chooseWatchAction(page, watchMenu(row, query), "Edit watch");
    const editor = row.getByRole("form");
    expect(
      await editor
        .getByLabel("Notification delivery", { exact: true })
        .locator("option")
        .evaluateAll((options) =>
          options.map((option) => (option as HTMLOptionElement).value)
        )
    ).toEqual(["in-app", "immediate"]);
    await editor
      .getByRole("button", { name: "Cancel edit", exact: true })
      .click();

    await runFixtureCheck(page, watch.id);
    const checkId = await runFixtureCheck(page, watch.id);
    const checked = (
      await (await page.request.get(`/api/jobs/${checkId}`)).json()
    ).job;
    expect(checked.result.newGalleries).toBe(1);
    expect(checked.result.notified).toBe(1);
    expect(
      (
        await (
          await page.request.get(`/api/__test/discord/${project}/posts`)
        ).json()
      ).length
    ).toBe(1);
    await page.getByRole("link", { name: "View check", exact: true }).click();
    const task = page
      .getByRole("dialog")
      .or(page.getByRole("complementary", { name: "Task details" }));
    await expect(task).toContainText("1 Discord notifications sent");
    await task.locator("summary", { hasText: /^Logs \(/ }).click();
    await expect(task).toContainText("Discord notification sent for");
    expect(errors).toEqual([]);
  });
});

test.describe.serial("following e-hentai watches", () => {
  const WARNING =
    "E-Hentai limits how fast H-Tosho can send requests. Each check takes several seconds and shares that limit with downloads and searches, so many E-Hentai watches slow those down.";

  test.afterEach(async ({ page }, testInfo) => {
    const cleanup = await page.request.delete(
      `/api/__test/ehentai-following/${testInfo.project.name}`
    );
    expect(cleanup.ok()).toBeTruthy();
    await removeAccount(page);
  });

  test("with an account saved, E-Hentai searches can be watched, with the request-limit warning", async ({
    page,
  }, testInfo) => {
    test.setTimeout(60_000);
    const project = testInfo.project.name;
    const query = `artist:e2e-ehentai-${project}`;
    await authenticate(page);
    await saveAccount(page);

    await page.goto(
      `/downloader?source=ehentai&q=${encodeURIComponent(query)}`
    );
    await expect(
      page.getByText(`E-Hentai fixture gallery ${project} 0`).first()
    ).toBeVisible();
    const watch = page.getByRole("button", { name: "Watch this search" });
    await expect(watch).toBeEnabled();
    await expect(page.getByText(WARNING, { exact: true })).toBeVisible();
    await watch.click();
    await expect(watch).toHaveAttribute("aria-pressed", "true");
    const created = (await listWatches(page)).find(
      (item) => item.source === "ehentai" && item.query.startsWith(query)
    );
    expect(created?.query).toBe(`${query} language:"english$"`);

    await page.goto("/downloader?tab=watched");

    await openWatches(page);
    const form = await openAddWatch(page);
    const source = form.getByRole("combobox", {
      name: "Watched search source",
    });
    await expect(source.locator("option")).toHaveText([
      "Hitomi.la",
      "nHentai",
      "E-Hentai",
    ]);
    await source.selectOption("ehentai");
    const panel = page.getByRole("dialog", { name: "Add watch" });
    await expect(panel.getByText(WARNING, { exact: true })).toBeVisible();
    await source.selectOption("hitomi");
    await expect(panel.getByText(WARNING, { exact: true })).toHaveCount(0);
    await source.selectOption("ehentai");
    await expect(panel.getByText(WARNING, { exact: true })).toBeVisible();
    await form
      .getByRole("combobox", { name: "Watched search query" })
      .fill(`${query}-hand`);
    await form.getByRole("button", { name: "Add watch", exact: true }).click();
    await expect
      .poll(async () => (await listWatches(page)).map((item) => item.query))
      .toContain(`${query}-hand language:"english$"`);
  });

  test("without an account, Watch on an E-Hentai search says why it's unavailable and still shows the request-limit warning", async ({
    page,
  }, testInfo) => {
    const query = `artist:e2e-ehentai-${testInfo.project.name}`;
    await authenticate(page);
    await page.goto(
      `/downloader?source=ehentai&q=${encodeURIComponent(query)}`
    );
    await expect(
      page
        .getByText(`E-Hentai fixture gallery ${testInfo.project.name} 0`)
        .first()
    ).toBeVisible();
    const watch = page.getByRole("button", { name: "Watch this search" });
    await expect(watch).toBeDisabled();
    const reason =
      "Save an E-Hentai account in Settings → Sources before watching E-Hentai.";
    await expect(page.getByText(reason, { exact: true })).toBeVisible();
    await expect(page.getByText(WARNING, { exact: true })).toBeVisible();
    await expect(watch).toHaveAccessibleDescription(`${reason} ${WARNING}`);
  });

  test("an E-Hentai watch saved before queries named their language shows its search as watched", async ({
    page,
  }, testInfo) => {
    const project = testInfo.project.name;
    const query = `artist:e2e-ehentai-${project}`;
    await authenticate(page);
    await saveAccount(page);
    const older = await page.request.post(
      `/api/__test/ehentai-following/${project}/older-watch`
    );
    expect(older.ok()).toBeTruthy();
    await page.goto(
      `/downloader?source=ehentai&q=${encodeURIComponent(query)}`
    );
    await expect(
      page.getByText(`E-Hentai fixture gallery ${project} 0`).first()
    ).toBeVisible();
    const watch = page.getByRole("button", { name: "Watch this search" });
    await expect(watch).toHaveAttribute("aria-pressed", "true");
    expect(
      (await listWatches(page)).filter((item) => item.query.startsWith(query))
    ).toHaveLength(1);
  });
});

test.describe.serial("following find links", () => {
  type Find = { source: string; galleryId: string; url: string; title: string };

  test.afterEach(async ({ page }, testInfo) => {
    const cleanup = await page.request.delete(
      `/api/__test/find-links/${testInfo.project.name}`
    );
    expect(cleanup.ok()).toBeTruthy();
  });

  test("downloading a find from the Following tab sends the find's own gallery link, for every provider", async ({
    page,
  }, testInfo) => {
    await authenticate(page);
    const seeded = await page.request.post(
      `/api/__test/find-links/${testInfo.project.name}`
    );
    expect(seeded.ok()).toBeTruthy();
    const finds = (await seeded.json()) as Find[];
    expect(finds.map((find) => find.source)).toEqual([
      "hitomi",
      "nhentai",
      "ehentai",
    ]);

    const sent: { source: string; galleryId: string; url?: string }[] = [];
    await page.route("**/api/settings/downloader", (route) =>
      route.fulfill({ json: downloaderSettings() })
    );
    await page.route("**/api/downloads/duplicates", (route) =>
      route.fulfill({ json: { reports: [], warnings: [] } })
    );
    await page.route("**/api/downloads/library-matches", (route) =>
      route.fulfill({ json: { reports: [], warnings: [] } })
    );
    await page.route("**/api/downloads", async (route) => {
      if (route.request().method() !== "POST") {
        await route.fallback();
        return;
      }
      sent.push(route.request().postDataJSON());
      await route.fulfill({
        status: 201,
        json: { id: 900 + sent.length, status: "queued" },
      });
    });

    await page.goto("/downloader?tab=watched");
    for (const find of finds) {
      await page
        .getByRole("button", { name: `Download ${find.title}`, exact: true })
        .click();
      await expect.poll(() => sent.length).toBe(finds.indexOf(find) + 1);
    }

    expect(
      sent.map(({ source, galleryId, url }) => ({ source, galleryId, url }))
    ).toEqual(
      finds.map(({ source, galleryId, url }) => ({ source, galleryId, url }))
    );
    expect(new URL(sent.at(-1)!.url!).hostname).toBe("exhentai.org");
  });
});
