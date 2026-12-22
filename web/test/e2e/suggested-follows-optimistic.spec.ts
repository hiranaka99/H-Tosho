import { expect, type Page, type Route } from "@playwright/test";
import { test } from "./webApp";
import type { WatchedSearch } from "../../../server/src/contracts/following";

/** A route the test answers later, so the UI can be checked mid-request. */
function held() {
  let release!: (answer: (route: Route) => Promise<void>) => void;
  const answer = new Promise<(route: Route) => Promise<void>>((resolve) => {
    release = resolve;
  });
  let arrived!: () => void;
  const requested = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  return {
    requested,
    release,
    handle: async (route: Route) => {
      arrived();
      await (
        await answer
      )(route);
    },
  };
}

function suggestion(artist: string) {
  return {
    artist,
    source: "hitomi",
    query: `artist:${artist}`,
    downloads: 3,
    liked: 0,
    titles: [`${artist} gallery`],
    lastDownloadedAt: null,
  };
}

function watchFor(artist: string, id: number): WatchedSearch {
  return {
    id,
    source: "hitomi",
    query: `artist:${artist}`,
    displayName: null,
    folderId: null,
    pausedAt: null,
    intervalMinutes: null,
    notificationMode: "in-app",
    effectiveIntervalMinutes: 15,
    nextCheckAt: null,
    revision: 1,
    coverageLimit: 25,
    lastCheckedAt: null,
    lastResultCount: null,
    seenCount: 0,
    lastNewCount: null,
    lastFindsAt: null,
    lastAttemptedAt: null,
    lastFailedAt: null,
    lastError: null,
    needsAccount: false,
    lastResults: [],
  };
}

async function openFollowing(page: Page) {
  await expect(
    await page.request.post("/api/auth/login", {
      data: { username: "upgrade-test", password: "upgrade-test-password" },
    })
  ).toBeOK();
  await page.goto("/downloader?tab=watched");
}

test("Suggested Follows Follow, Dismiss and Undo respond before their requests settle", async ({
  page,
}) => {
  // The server's view of suggestions, which the mocked actions keep current.
  let offered = ["e2e-suggest-ann", "e2e-suggest-bea"];
  let suggestionReads = 0;
  await page.route("**/api/watched-searches/suggestions", (route) => {
    suggestionReads++;
    return route.fulfill({ json: { items: offered.map(suggestion) } });
  });
  let watchListReads = 0;
  // Either watch listing, slim or with finds.
  await page.route(
    (url) => url.pathname === "/api/watched-searches",
    (route) => {
      if (route.request().method() === "GET") watchListReads++;
      return route.fallback();
    }
  );
  const follow = held();
  await page.route("**/api/watched-searches/suggestions/follow", follow.handle);
  const dismiss = held();
  await page.route(
    "**/api/watched-searches/suggestions/dismiss",
    dismiss.handle
  );

  await openFollowing(page);
  const section = page.getByRole("region", { name: "Suggested follows" });
  const followAnn = section.getByRole("button", {
    name: "Follow e2e-suggest-ann",
  });
  const dismissBea = section.getByRole("button", {
    name: "Don’t suggest e2e-suggest-bea",
  });
  await expect(followAnn).toBeVisible();
  const manage = page.getByRole("button", { name: /^Manage watches \(\d+\)/ });
  await expect(manage).toBeVisible();
  const watchCount = Number(
    /\((\d+)\)/.exec((await manage.textContent()) ?? "")?.[1]
  );
  await expect.poll(() => watchListReads).toBeGreaterThan(0);
  const readsBefore = watchListReads;

  // Follow: the suggestion leaves at once; the returned watch joins the list.
  await followAnn.click();
  await follow.requested;
  await expect(followAnn).toBeHidden();
  const suggestionReadsBeforeSettle = suggestionReads;
  offered = offered.filter((artist) => artist !== "e2e-suggest-ann");
  follow.release((route) =>
    route.fulfill({ status: 201, json: watchFor("e2e-suggest-ann", 9_101) })
  );
  await expect(
    page.getByRole("button", {
      name: `Manage watches (${watchCount + 1})`,
    })
  ).toBeVisible();
  await expect(
    page.getByRole("status").filter({ hasText: "Following e2e-suggest-ann" })
  ).toBeVisible();
  // A later read of suggestions agrees with the server and keeps it gone.
  await expect
    .poll(() => suggestionReads)
    .toBeGreaterThan(suggestionReadsBeforeSettle);
  await expect(followAnn).toBeHidden();
  expect(watchListReads).toBe(readsBefore);

  // Dismiss: hidden at once, then Undo brings it back at once.
  await dismissBea.click();
  await dismiss.requested;
  await expect(dismissBea).toBeHidden();
  offered = offered.filter((artist) => artist !== "e2e-suggest-bea");
  dismiss.release((route) => route.fulfill({ json: { ok: true } }));
  const hidden = page
    .getByRole("status")
    .filter({ hasText: "Suggestion hidden" });
  await expect(hidden).toBeVisible();

  const undo = held();
  await page.unroute("**/api/watched-searches/suggestions/dismiss");
  await page.route("**/api/watched-searches/suggestions/dismiss", undo.handle);
  await hidden.getByRole("button", { name: "Undo", exact: true }).click();
  await undo.requested;
  await expect(dismissBea).toBeVisible();
  offered = [...offered, "e2e-suggest-bea"];
  const readsBeforeUndo = suggestionReads;
  undo.release((route) => route.fulfill({ json: { ok: true } }));
  await expect.poll(() => suggestionReads).toBeGreaterThan(readsBeforeUndo);
  await expect(dismissBea).toBeVisible();

  // Undoing the follow drops the watch and brings the suggestion back at once.
  const unfollow = held();
  await page.route("**/api/watched-searches/9101", unfollow.handle);
  await page
    .getByRole("status")
    .filter({ hasText: "Following e2e-suggest-ann" })
    .getByRole("button", { name: "Undo", exact: true })
    .click();
  await unfollow.requested;
  await expect(followAnn).toBeVisible();
  await expect(
    page.getByRole("button", { name: `Manage watches (${watchCount})` })
  ).toBeVisible();
  offered = ["e2e-suggest-ann", ...offered];
  unfollow.release((route) => route.fulfill({ json: { ok: true } }));
  await expect(followAnn).toBeVisible();
  expect(watchListReads).toBe(readsBefore);
});

test("clicking a message and using Undo leave Manage watches open", async ({
  page,
}) => {
  let dismissed = false;
  await page.route("**/api/watched-searches/suggestions", (route) =>
    route.fulfill({ json: { items: dismissed ? [] : [suggestion("Bea")] } })
  );
  await page.route("**/api/watched-searches/suggestions/dismiss", (route) => {
    dismissed = route.request().postDataJSON().dismissed;
    return route.fulfill({ json: { ok: true } });
  });
  await openFollowing(page);
  const dismiss = page.getByRole("button", { name: "Don’t suggest Bea" });
  await dismiss.click();
  const message = page.getByText("Suggestion hidden", { exact: true });
  await expect(message).toBeVisible();
  await page.getByRole("button", { name: /^Manage watches/ }).click();
  const dialog = page.getByRole("dialog", { name: "Manage watches" });
  await expect(dialog).toBeVisible();
  await message.click();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(message).toBeHidden();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dismiss).toBeVisible();
});

test("A failed Suggested Follow action restores the suggestion and watch list", async ({
  page,
}) => {
  await page.route("**/api/watched-searches/suggestions", (route) =>
    route.fulfill({
      json: { items: [suggestion("e2e-suggest-cal")] },
    })
  );
  const follow = held();
  await page.route("**/api/watched-searches/suggestions/follow", follow.handle);
  const dismiss = held();
  await page.route(
    "**/api/watched-searches/suggestions/dismiss",
    dismiss.handle
  );

  await openFollowing(page);
  const section = page.getByRole("region", { name: "Suggested follows" });
  const followCal = section.getByRole("button", {
    name: "Follow e2e-suggest-cal",
  });
  await expect(followCal).toBeVisible();
  const manage = page.getByRole("button", { name: /^Manage watches \(\d+\)/ });
  const watchLabel = (await manage.textContent()) ?? "";

  await followCal.click();
  await follow.requested;
  await expect(followCal).toBeHidden();
  follow.release((route) =>
    route.fulfill({ status: 500, json: { error: "Follow fixture failed" } })
  );
  await expect(followCal).toBeVisible();
  await expect(
    page.getByRole("alert").filter({ hasText: "Follow fixture failed" })
  ).toBeVisible();
  await expect(manage).toHaveText(watchLabel);

  const dismissCal = section.getByRole("button", {
    name: "Don’t suggest e2e-suggest-cal",
  });
  await dismissCal.click();
  await dismiss.requested;
  await expect(dismissCal).toBeHidden();
  dismiss.release((route) =>
    route.fulfill({ status: 500, json: { error: "Dismiss fixture failed" } })
  );
  await expect(dismissCal).toBeVisible();
  await expect(
    page.getByRole("alert").filter({ hasText: "Dismiss fixture failed" })
  ).toBeVisible();
});
