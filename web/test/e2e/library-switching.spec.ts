import { expect, test, type Page } from "@playwright/test";
import { animationsSettled, pickLibrary, requestsSettled } from "./libraryPage";
import { sweepTargets } from "./prefetchIntent";

/** Library 7 holds two shelf pages (50 series); library 8 holds three. */
const SHELVES: Record<number, { id: number; name: string; cover: string }[]> = {
  7: Array.from({ length: 50 }, (_, index) => ({
    id: 100 + index,
    name: `Manga ${String(index + 1).padStart(2, "0")}`,
    cover: `/api/kavita/series/${100 + index}/cover`,
  })),
  8: Array.from({ length: 3 }, (_, index) => ({
    id: 200 + index,
    name: `Other ${index + 1}`,
    cover: `/api/kavita/series/${200 + index}/cover`,
  })),
};

/** Requests the page made, by path, in order. */
async function mockLibraries(page: Page) {
  const requests: string[] = [];
  page.on("request", (request) =>
    requests.push(new URL(request.url()).pathname)
  );
  await page.route("**/api/kavita/status", (route) =>
    route.fulfill({ json: { configured: true, hasApiKey: true } })
  );
  await page.route("**/api/kavita/libraries", (route) =>
    route.fulfill({
      json: [
        { id: 7, name: "Manga", seriesCount: 50, matchedCount: 0 },
        { id: 8, name: "Other", seriesCount: 3, matchedCount: 0 },
      ],
    })
  );
  await page.route("**/api/kavita/libraries/*/series", (route) => {
    const id = Number(route.request().url().split("/").at(-2));
    return route.fulfill({
      json: (SHELVES[id] ?? []).map((row) => ({
        ...row,
        status: "matched",
        providerId: `p-${row.id}`,
        artists: ["Sample Artist"],
        tags: [],
        bookCount: 1,
      })),
    });
  });
  await page.route("**/api/libraries/*/override", (route) => {
    const id = Number(route.request().url().split("/").at(-2));
    return route.fulfill({
      json: { libraryId: id, priority: [], autoMatch: true },
    });
  });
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
  await page.goto("/");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Home", exact: true })
  ).toBeVisible();
  return requests;
}

test("new pages start at the top and history restores a scrolled library", async ({
  page,
  isMobile,
}) => {
  await page.clock.install();
  await mockLibraries(page);
  await page.goto("/libraries/7");
  const firstSeries = page.getByText("Manga 01", { exact: true });
  await expect(firstSeries).toBeVisible();
  const main = page.getByRole("main");
  await main.evaluate((element) => element.scrollTo(0, 1200));
  await expect(main).toHaveJSProperty("scrollTop", 1200);

  for (const name of ["Home", "Tasks", "Discover", "Settings"]) {
    if (isMobile)
      await page.getByRole("button", { name: "Open navigation" }).click();
    await page
      .getByRole("navigation", { name: "Primary navigation" })
      .getByRole("link", { name, exact: true })
      .click();
    const heading = name === "Discover" ? "Discover galleries" : name;
    await expect(
      main.getByRole("heading", { name: heading, exact: true })
    ).toBeVisible();
    await expect(main).toHaveJSProperty("scrollTop", 0);
    if (name === "Settings") {
      await main.evaluate((element) => element.scrollTo(0, 150));
      await expect(main).toHaveJSProperty("scrollTop", 150);
      // The shelf must load again after its cached rows expire.
      await page.clock.fastForward("06:00");
    }

    await page.goBack();
    await expect(firstSeries).toBeVisible();
    await expect(main).toHaveJSProperty("scrollTop", 1200);
  }

  await page.goForward();
  await expect(
    main.getByRole("heading", { name: "Settings", exact: true })
  ).toBeVisible();
  await expect(main).toHaveJSProperty("scrollTop", 150);

  const sources = main.getByRole("tab", { name: "Sources" });
  await sources.click();
  await expect(sources).toHaveAttribute("aria-selected", "true");
  await expect(main).toHaveJSProperty("scrollTop", 150);
});

/** Counts React commits through the DevTools hook React reports every commit to. */
async function countCommits(page: Page) {
  await page.addInitScript(() => {
    const target = window as unknown as { reactCommits: number };
    target.reactCommits = 0;
    // React reports each commit to the DevTools hook, when one is installed.
    Reflect.set(window, "__REACT_DEVTOOLS_GLOBAL_HOOK__", {
      supportsFiber: true,
      renderers: new Map(),
      inject: () => 1,
      onScheduleFiberRoot() {},
      onCommitFiberRoot() {
        target.reactCommits++;
      },
      onCommitFiberUnmount() {},
      onPostCommitFiberRoot() {},
      checkDCE() {},
    });
  });
  return () =>
    page.evaluate(
      () => (window as unknown as { reactCommits: number }).reactCommits
    );
}

/** Records every Web Animation the page starts, with its target and first frame. */
async function recordAnimations(page: Page) {
  await page.addInitScript(() => {
    const target = window as unknown as {
      startedAnimations: {
        motionId: string | null;
        panel: boolean;
        from: string;
      }[];
    };
    target.startedAnimations = [];
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (keyframes, options) {
      const frames = Array.isArray(keyframes) ? keyframes : [];
      target.startedAnimations.push({
        motionId: this.getAttribute("data-library-motion-id"),
        panel: this.classList.contains("ui-tab-panel"),
        from: JSON.stringify(frames[0] ?? null),
      });
      return animate.call(this, keyframes, options);
    };
  });
  return {
    reset: () =>
      page.evaluate(() => {
        (
          window as unknown as { startedAnimations: unknown[] }
        ).startedAnimations = [];
      }),
    read: () =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              startedAnimations: {
                motionId: string | null;
                panel: boolean;
                from: string;
              }[];
            }
          ).startedAnimations
      ),
  };
}

const libraryTabs = (page: Page) =>
  page.getByRole("radiogroup", { name: "Kavita library", exact: true });

for (const [shelf, expected] of [
  ["7", ["/api/kavita/libraries/7/series", "/api/libraries/7/override"]],
  ["review", ["/api/series/needs-review"]],
] as const) {
  test(`opening the ${shelf} shelf warms its data before auth resolves`, async ({
    page,
  }) => {
    const requests = await mockLibraries(page);
    const auth = Promise.withResolvers<void>();
    await page.route("**/api/auth/status", async (route) => {
      await auth.promise;
      await route.continue();
    });
    await page.route("**/api/series/needs-review", (route) =>
      route.fulfill({ json: [] })
    );
    try {
      await page.goto(`/libraries/${shelf}`);
      for (const path of expected)
        await expect.poll(() => requests).toContain(path);
    } finally {
      auth.resolve();
    }
    await expect(
      shelf === "review"
        ? page.getByRole("heading", { name: "Review queue", exact: true })
        : page.getByText("Manga 01", { exact: true })
    ).toBeVisible();
    await requestsSettled(page);
    for (const path of expected)
      expect(requests.filter((request) => request === path)).toHaveLength(1);
  });
}

for (const intent of ["hover", "focus"] as const) {
  test(`review badge ${intent} warms the Review Queue without navigating`, async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name === "mobile", "Desktop sidebar intent");
    await page.route("**/api/series/low-confidence", (route) =>
      route.fulfill({ json: { count: 3, threshold: 0.8 } })
    );
    await page.route("**/api/series/needs-review", (route) =>
      route.fulfill({ json: [] })
    );
    const requests = await mockLibraries(page);
    const badge = page.getByRole("link", { name: "Review queue · 3" });
    await expect(badge).toBeVisible();
    expect(requests).not.toContain("/api/series/needs-review");
    await badge[intent]();
    await expect.poll(() => requests).toContain("/api/series/needs-review");
    await expect(page).toHaveURL("/");
  });
}

test("hovering or focusing a library tab prefetches its series and auto-match settings", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name === "mobile",
    "Phones pick a library from a select, which has no hover"
  );
  const requests = await mockLibraries(page);
  await page.goto("/libraries/7");
  await expect(page.getByText("Manga 01", { exact: true })).toBeVisible();
  await sweepTargets(libraryTabs(page).getByRole("radio"));
  const cards = page.getByRole("button", {
    name: /^Review metadata for Manga/,
  });
  await sweepTargets(cards);
  await cards.first().dispatchEvent("pointerdown", { button: 2 });
  await requestsSettled(page);
  expect(requests.filter((path) => /^\/api\/series\/\d/.test(path))).toEqual(
    []
  );
  expect(requests).not.toContain("/api/kavita/libraries/8/series");
  await cards.first().dispatchEvent("pointerdown", { button: 0 });
  await expect.poll(() => requests).toContain("/api/series/100");

  await libraryTabs(page)
    .getByRole("radio", { name: "Other", exact: true })
    .hover();
  await expect
    .poll(() => requests.filter((path) => path.includes("/8/")))
    .toEqual(["/api/kavita/libraries/8/series", "/api/libraries/8/override"]);
  // Still on library 7: prefetching never switches the shelf.
  await expect(page).toHaveURL(/\/libraries\/7$/);
  await expect(page.getByText("Manga 01", { exact: true })).toBeVisible();

  // Focusing (keyboard) prefetches too, and a fresh prefetch is not repeated.
  await page.mouse.move(0, 0);
  await libraryTabs(page)
    .getByRole("radio", { name: "Manga", exact: true })
    .focus();
  await libraryTabs(page)
    .getByRole("radio", { name: "Other", exact: true })
    .focus();
  await requestsSettled(page);
  expect(requests.filter((path) => path.includes("/8/"))).toHaveLength(2);

  // The prefetched shelf opens without another round-trip.
  await libraryTabs(page)
    .getByRole("radio", { name: "Other", exact: true })
    .click();
  await expect(page.getByText("Other 1", { exact: true })).toBeVisible();
  await requestsSettled(page);
  expect(requests.filter((path) => path.includes("/8/"))).toHaveLength(2);
});

test("switching to a cached library swaps the shelf in one commit without card or fade-in animations", async ({
  page,
}) => {
  const commits = await countCommits(page);
  const animations = await recordAnimations(page);
  await mockLibraries(page);
  // The sidebar's deferred startup reads commit too; have them done before counting.
  const startup = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/app-update/status" &&
      new URL(page.url()).pathname === "/libraries/7"
  );
  await page.goto("/libraries/7");
  await expect(page.getByText("Manga 01", { exact: true })).toBeVisible();
  await startup;
  // Visit library 8 once so both shelves are cached, then come back.
  await pickLibrary(page, "Other");
  await expect(page.getByText("Other 1", { exact: true })).toBeVisible();
  await pickLibrary(page, "Manga");
  await expect(page.getByText("Manga 01", { exact: true })).toBeVisible();
  // Select a series, so the switch has a selection to drop.
  await page.getByRole("button", { name: "Select to merge" }).click();
  await page
    .getByRole("button", { name: "Select Manga 01", exact: true })
    .click();
  await expect(page.getByText("1 selected", { exact: true })).toBeVisible();
  await animationsSettled(page);
  await requestsSettled(page);

  await animations.reset();
  const before = await commits();
  await pickLibrary(page, "Other");
  await expect(page.getByText("Other 1", { exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/libraries\/8$/);
  await animationsSettled(page);
  await requestsSettled(page);

  expect((await commits()) - before).toBe(1);
  await expect(
    page.getByRole("status", { name: "Loading series" })
  ).toHaveCount(0);
  // The other library's selection is dropped.
  await expect(page.getByText("0 selected", { exact: true })).toBeVisible();
  const started = await animations.read();
  expect(started.filter((animation) => animation.motionId !== null)).toEqual(
    []
  );
  expect(
    started.filter(
      (animation) => animation.panel && /"opacity":0[,}]/.test(animation.from)
    )
  ).toEqual([]);
});

test("below-the-fold cards are contained, and an open card menu stays fully visible on every row", async ({
  page,
}) => {
  await mockLibraries(page);
  await page.goto("/libraries/7");
  await expect(page.getByText("Manga 01", { exact: true })).toBeVisible();
  const card = (name: string) =>
    page.locator("[data-library-motion-id]").filter({
      has: page.getByText(name, { exact: true }),
    });
  await expect(card("Manga 01")).not.toHaveCSS("content-visibility", "auto");
  await expect(card("Manga 40")).toHaveCSS("content-visibility", "auto");

  for (const name of ["Manga 01", "Manga 20", "Manga 40"]) {
    const trigger = page.getByRole("button", {
      name: `Actions for ${name}`,
      exact: true,
    });
    await trigger.scrollIntoViewIfNeeded();
    await trigger.click();
    const menu = page.getByRole("menu", {
      name: `Actions for ${name}`,
      exact: true,
    });
    await expect(menu).toBeVisible();
    await menu.scrollIntoViewIfNeeded();
    // Every corner of the menu is the menu itself: nothing clips or covers it.
    const hits = await menu.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      return [
        [bounds.left + 2, bounds.top + 2],
        [bounds.right - 2, bounds.top + 2],
        [bounds.left + 2, bounds.bottom - 2],
        [bounds.right - 2, bounds.bottom - 2],
      ].map(([x, y]) => element.contains(document.elementFromPoint(x, y)));
    });
    expect(hits, name).toEqual([true, true, true, true]);
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
  }
});

test("typing on page two never mounts the unfiltered first page", async ({
  page,
}) => {
  await mockLibraries(page);
  await page.goto("/libraries/7");
  await page
    .getByRole("navigation", { name: "Pages" })
    .getByRole("button", { name: "Next", exact: true })
    .click();
  await expect(page.getByText("Manga 41", { exact: true })).toBeVisible();
  // Inspect inserted nodes even if React replaces them before the next frame.
  const flash = await page.evaluateHandle(() => {
    const seen: string[] = [];
    new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes)
          if (node.textContent?.includes("Manga 01")) seen.push("Manga 01");
    }).observe(document.body, { childList: true, subtree: true });
    return seen;
  });
  await page.getByLabel("Filter series, artists or tags").fill("Manga 2");
  await expect(page.getByText("Manga 20", { exact: true })).toBeVisible();
  expect(await flash.jsonValue()).toEqual([]);
});

test("hovering Next warms the next page's first six covers, and Next still works by keyboard and touch", async ({
  page,
}, testInfo) => {
  const requests = await mockLibraries(page);
  await page.goto("/libraries/7");
  await expect(page.getByText("Manga 01", { exact: true })).toBeVisible();
  const pager = page.getByRole("navigation", { name: "Pages" });
  const next = pager.getByRole("button", { name: "Next", exact: true });
  const nextPageCovers = SHELVES[7].slice(40, 46).map((row) => row.cover);
  const laterCovers = SHELVES[7].slice(46).map((row) => row.cover);
  expect(requests.filter((path) => nextPageCovers.includes(path))).toEqual([]);

  if (testInfo.project.name === "mobile") {
    // A tap still turns the page.
    await next.tap();
  } else {
    await next.hover();
    await expect
      .poll(() => nextPageCovers.every((cover) => requests.includes(cover)))
      .toBe(true);
    expect(requests.filter((path) => laterCovers.includes(path))).toEqual([]);
    // Keyboard: Next is reachable and activates with Enter.
    await next.focus();
    await page.keyboard.press("Enter");
  }
  await expect(page.getByText("Manga 41", { exact: true })).toBeVisible();
  await expect(
    pager.getByRole("button", { name: "2", exact: true })
  ).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("main")).toHaveJSProperty("scrollTop", 0);
});
