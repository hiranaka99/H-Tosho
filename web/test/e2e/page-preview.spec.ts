import { expect, test, type Page, type Route } from "@playwright/test";
import { recommendationSet, seriesRow } from "./fixtures";
import { animationsSettled, requestsSettled, mockKavita } from "./libraryPage";
import { authenticate } from "./auth";

const title = "Garden Stories";
const archive = "/library/Garden Stories/Chapter 01.cbz";
const imageNames = ["01.png", "02.png", "03.png", "04.png", "05.png"];
const gallery = {
  source: "hitomi",
  galleryId: "reader-sample",
  title,
  artists: ["Sample Artist"],
  tags: [],
  pageCount: imageNames.length,
};
const galleryPages = imageNames.map((name) => `/reader-fixture/${name}`);

function serveImage(route: Route, height = 800) {
  return route.fulfill({
    contentType: "image/svg+xml",
    headers: { "cache-control": "private, max-age=3600" },
    body: `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="${height}"><rect width="100%" height="100%" fill="purple"/></svg>`,
  });
}

async function openSeriesPreview(page: Page, images = imageNames) {
  await mockKavita(page, [seriesRow({ id: 50, name: title })]);
  await page.route(/\/api\/cbz\/series\/50(?:\?|$)/, (route) =>
    route.fulfill({
      json: {
        seriesId: 50,
        name: title,
        dir: "/library/Garden Stories",
        reason: null,
        files: [archive],
        unlisted: [],
        chapterNumbers: {},
        firstImages: images,
      },
    })
  );
  await page.goto("/libraries/7");
  await page.getByRole("button", { name: `Actions for ${title}` }).click();
  await page.getByRole("menuitem", { name: "Preview pages" }).click();
  return page.getByRole("group", { name: `Page preview for ${title}` });
}

async function openGalleryDetail(
  page: Page,
  previewFallbacks?: (string | null)[]
) {
  await page.route("**/api/doujin/search", (route) =>
    route.fulfill({ json: { items: [gallery], total: 1 } })
  );
  await page.route("**/api/doujin/gallery", (route) =>
    route.fulfill({
      json: { ...gallery, previewPages: galleryPages, previewFallbacks },
    })
  );
  await page.goto("/downloader?tab=search&q=garden");
  await page
    .getByRole("button", { name: `View details for ${title}` })
    .first()
    .click();
  return page.getByRole("group", { name: `Page preview for ${title}` });
}

function isPage(url: string, name: string) {
  const parsed = new URL(url);
  return (
    parsed.searchParams.get("name") === name ||
    parsed.pathname.endsWith(`/reader-fixture/${name}`)
  );
}

test.beforeEach(async ({ page }) => {
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({ json: recommendationSet() })
  );
  await authenticate(page);
});

test("Series Preview keeps the current page visible while a slow page loads", async ({
  page,
}) => {
  const slowPage = Promise.withResolvers<void>();
  await page.route("**/api/cbz/page?**", async (route) => {
    if (isPage(route.request().url(), "02.png")) await slowPage.promise;
    await serveImage(route);
  });

  try {
    const reader = await openSeriesPreview(page);
    const image = reader.getByRole("img", { name: /^Page 1 of 5/ });
    await expect(image).toHaveJSProperty("naturalWidth", 600);
    const firstFrame = await image.elementHandle();

    await reader
      .getByRole("button", { name: "Next page", exact: true })
      .click();
    await expect(
      reader.getByRole("status", { name: "Loading page 2" })
    ).toBeVisible();
    await expect(image).toBeVisible({ timeout: 1000 });
    await expect(image).toHaveJSProperty("naturalWidth", 600);

    slowPage.resolve();
    const secondFrame = reader.getByRole("img", { name: /^Page 2 of 5/ });
    await expect(secondFrame).toHaveJSProperty("naturalWidth", 600);
    expect(
      await secondFrame.evaluate(
        (element, first) => element === first,
        firstFrame
      )
    ).toBe(true);
  } finally {
    slowPage.resolve();
  }
});

for (const [entryPoint, open, routePattern] of [
  ["Series Preview", openSeriesPreview, "**/api/cbz/page?**"],
  ["Gallery Detail", openGalleryDetail, "**/reader-fixture/*"],
] as const) {
  test(`${entryPoint} zooms with the wheel only over the image and keeps page shortcuts`, async ({
    page,
    isMobile,
  }) => {
    test.skip(isMobile, "Mouse wheel");
    await page.route(routePattern, (route) => serveImage(route));
    const reader = await open(page);
    const image = reader.getByRole("img", { name: /^Page 1 of 5/ });
    await expect(image).toHaveJSProperty("naturalWidth", 600);
    await animationsSettled(page);
    await expect(reader.getByText(/turn pages ·/)).toHaveCount(0);

    const box = await image.boundingBox();
    if (!box) throw new Error("Missing page image");
    const x = box.x + box.width * 0.75;
    const y = box.y + box.height * 0.25;
    const zoom = reader.getByRole("group", { name: "Zoom", exact: true });
    // Both positions are covered by the page-turn buttons at 100%.
    await page.mouse.move(box.x - 20, y);
    await page.mouse.wheel(0, -100);
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, -100);
    await expect(zoom).toHaveText("150%");
    const enlarged = await image.boundingBox();
    if (!enlarged) throw new Error("Missing zoomed image");
    expect(enlarged.height).toBeCloseTo(box.height * 1.5, 0);
    expect(Math.abs(enlarged.y + enlarged.height * 0.25 - y)).toBeLessThan(2);
    await page.mouse.wheel(0, 100);
    await expect(zoom).toHaveText("100%");

    await page.mouse.click(x, y);
    await expect(
      reader.getByRole("img", { name: /^Page 2 of 5/ })
    ).toBeVisible();
    await reader.press("ArrowLeft");
    await expect(image).toBeVisible();
    await reader.press("+");
    await expect(zoom).toHaveText("150%");
    await reader.press("-");
    await expect(zoom).toHaveText("100%");
  });

  test(`${entryPoint} turns to a ready page at its correct zoomed size without a flash`, async ({
    page,
  }) => {
    await page.route(routePattern, (route) =>
      serveImage(route, isPage(route.request().url(), "02.png") ? 1200 : 800)
    );
    const adjacent = page.waitForResponse((response) =>
      isPage(response.url(), "02.png")
    );
    const reader = await open(page);
    await (await adjacent).finished();
    await expect(
      reader.getByRole("img", { name: /^Page 1 of 5/ })
    ).toHaveJSProperty("naturalWidth", 600);
    const fit = reader.getByRole("button", { name: "Fit width" });
    if (!test.info().project.use.isMobile) {
      await fit.focus();
      await expect(page.getByRole("tooltip")).toHaveText("Fit width");
      await page.keyboard.press("Escape");
      await expect(page.getByRole("tooltip")).toHaveCount(0);
      await expect(fit).toBeFocused();
    }
    await fit.click();
    await reader.getByRole("button", { name: "Zoom in", exact: true }).click();
    await animationsSettled(page);
    // Drop Playwright's Fetch interception once the preload is cached: Chromium
    // 161+ bypasses synchronous MemoryCache reuse for <img> while Fetch.enable
    // is active, turning an instant preloaded swap into an async round-trip.
    await page.unrouteAll({ behavior: "wait" });

    const observed = await reader.evaluate(async (root) => {
      const initial = root.querySelector("img")!;
      const loading = '[role="status"][aria-label="Loading page 2"]';
      let flashed = false;
      const observer = new MutationObserver((records) => {
        flashed ||= records.some((record) =>
          Array.from(record.addedNodes).some(
            (node) => node instanceof Element && node.matches(loading)
          )
        );
      });
      observer.observe(root, { subtree: true, childList: true });

      root.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })
      );
      const frames = [];
      for (let index = 0; index < 5; index++) {
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve())
        );
        const image = root.querySelector("img");
        frames.push({
          sameImage: image === initial,
          hasPixels: Boolean(image?.complete && image.naturalWidth),
          pageTwo: Boolean(image?.alt.startsWith("Page 2 of ")),
          sized: image?.height === (image?.parentElement?.clientWidth ?? 0) * 3,
          highPriority: image?.fetchPriority === "high",
        });
      }
      observer.disconnect();
      return { flashed, frames };
    });

    expect(observed.flashed).toBe(false);
    expect(
      observed.frames.every((frame) => frame.sameImage && frame.hasPixels)
    ).toBe(true);
    const firstNewFrame = observed.frames.find((frame) => frame.pageTwo);
    expect(firstNewFrame).toMatchObject({ sized: true, highPriority: true });
  });
}

test("Series Preview keeps an overlapping preload and honors every key in a burst", async ({
  page,
}) => {
  const slowPage = Promise.withResolvers<void>();
  let slowRequests = 0;
  await page.route("**/api/cbz/page?**", async (route) => {
    if (isPage(route.request().url(), "03.png")) {
      slowRequests++;
      await slowPage.promise;
    }
    await serveImage(route);
  });

  try {
    const reader = await openSeriesPreview(page);
    const selector = reader.getByLabel("Preview page");
    await expect(
      reader.getByRole("img", { name: /^Page 1 of 5/ })
    ).toHaveJSProperty("naturalWidth", 600);
    await expect.poll(() => slowRequests).toBe(1);

    await reader.press("ArrowRight");
    await expect(
      reader.getByRole("img", { name: /^Page 2 of 5/ })
    ).toBeVisible();
    await reader.press("ArrowRight");
    await expect(
      reader.getByRole("status", { name: "Loading page 3" })
    ).toBeVisible();

    await reader.evaluate((root) => {
      for (const key of ["ArrowRight", "ArrowRight", "ArrowLeft"])
        root.dispatchEvent(
          new KeyboardEvent("keydown", { key, bubbles: true })
        );
    });
    await expect(selector).toHaveValue("3");
    const latest = reader.getByRole("img", { name: /^Page 4 of 5/ });
    await expect(latest).toHaveJSProperty("naturalWidth", 600);

    const slowResponse = page.waitForResponse((response) =>
      isPage(response.url(), "03.png")
    );
    slowPage.resolve();
    await (await slowResponse).finished();
    await requestsSettled(page);
    await expect(latest).toBeVisible();
    expect(slowRequests).toBe(1);

    await reader.press("ArrowLeft");
    await expect(
      reader.getByRole("img", { name: /^Page 3 of 5/ })
    ).toHaveJSProperty("naturalWidth", 600);
  } finally {
    slowPage.resolve();
  }
});

test("Gallery Detail uses the alternate image and can retry a failed page", async ({
  page,
}) => {
  let retry = false;
  await page.route("**/reader-fixture/*", (route) => {
    const url = route.request().url();
    if (isPage(url, "02.png") || (isPage(url, "03.png") && !retry))
      return route.fulfill({ status: 503 });
    return serveImage(route);
  });
  const reader = await openGalleryDetail(page, [
    null,
    "/reader-fixture/alternate.png",
  ]);
  await reader.press("ArrowRight");
  const alternate = reader.getByRole("img", { name: /^Page 2 of 5/ });
  await expect(alternate).toHaveAttribute(
    "src",
    /\/reader-fixture\/alternate\.png$/
  );
  await expect(alternate).toHaveJSProperty("naturalWidth", 600);

  await reader.press("ArrowRight");
  const failure = reader.getByRole("alert");
  await expect(failure).toContainText("Page 3 didn’t load");
  retry = true;
  await failure.getByRole("button", { name: "Retry page" }).click();
  await expect(
    reader.getByRole("img", { name: /^Page 3 of 5/ })
  ).toHaveJSProperty("naturalWidth", 600);
});

test("Scrubbing requests only the committed page and neighbours", async ({
  page,
}) => {
  let requests = 0;
  await page.route("**/api/cbz/page?**", (route) => {
    requests++;
    return serveImage(route);
  });
  const reader = await openSeriesPreview(
    page,
    Array.from({ length: 60 }, (_, i) => i + ".png")
  );
  const thumb = reader.getByRole("slider", { name: "Go to page" });
  await expect(thumb).toHaveAttribute("aria-valuenow", "1");
  const track = thumb.locator("../..");
  const box = await track.boundingBox();
  if (!box) throw new Error("Missing page track");
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + 8, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width + 2, y, { steps: 40 });
  await expect(thumb).toHaveAttribute("aria-valuenow", "60");
  await expect(
    reader.getByRole("combobox", { name: "Preview page" })
  ).toHaveValue("0");
  await page.mouse.up();
  await expect(
    reader.getByRole("combobox", { name: "Preview page" })
  ).toHaveValue("59");
  expect(requests).toBeLessThan(12);
  await thumb.press("ArrowLeft");
  await expect(
    reader.getByRole("combobox", { name: "Preview page" })
  ).toHaveValue("58");
});

test("Cancelling a touch drag leaves the preview on its original page", async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, "Touch gesture");
  await page.route("**/api/cbz/page?**", (route) => serveImage(route));
  const reader = await openSeriesPreview(page);
  const thumb = reader.getByRole("slider", { name: "Go to page" });
  const box = await thumb.locator("../..").boundingBox();
  if (!box) throw new Error("Missing page track");
  const y = box.y + box.height / 2;
  const touch = await page.context().newCDPSession(page);
  await touch.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: box.x + 8, y }],
  });
  await touch.send("Input.dispatchTouchEvent", {
    type: "touchMove",
    touchPoints: [{ x: box.x + box.width - 4, y }],
  });
  await expect(thumb).toHaveAttribute("aria-valuenow", "5");
  await touch.send("Input.dispatchTouchEvent", {
    type: "touchCancel",
    touchPoints: [],
  });
  await expect(thumb).toHaveAttribute("aria-valuenow", "1");
  await expect(
    reader.getByRole("combobox", { name: "Preview page" })
  ).toHaveValue("0");
});

test("Reader controls line up as even rows on a phone", async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, "Phone layout");
  await page.route("**/api/cbz/page?**", (route) => serveImage(route));
  const reader = await openSeriesPreview(
    page,
    Array.from({ length: 106 }, (_, i) => i + ".png")
  );
  await reader
    .getByRole("combobox", { name: "Preview page" })
    .selectOption("12");
  await animationsSettled(page);

  for (const width of [320, 360, 440]) {
    await page.setViewportSize({ width, height: 900 });
    const rows = await reader.evaluate((root) =>
      ["Turn pages", "Page view"].map((label) => {
        const row = root.querySelector(`[aria-label="${label}"]`)!;
        const { left, right } = row.getBoundingClientRect();
        const cells = row.querySelectorAll(":scope > *, [role=group] > *");
        return {
          left,
          right,
          heights: Array.from(
            cells,
            (cell) => cell.getBoundingClientRect().height
          ),
          overflow: row.scrollWidth - row.clientWidth,
        };
      })
    );
    const [turn, view] = rows;
    expect(view.left).toBeCloseTo(turn.left, 0);
    expect(view.right).toBeCloseTo(turn.right, 0);
    for (const row of rows) {
      expect(new Set(row.heights)).toEqual(new Set([44]));
      expect(row.overflow).toBe(0);
    }
  }
});
