import { expect, test } from "@playwright/test";
import type { WatchedSearch } from "../../../server/src/contracts/following";
import { jobFixture } from "./fixtures";

test("Watched keeps large saved lists cheap and follows checks promptly", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  const baseline = process.env.HTOSHO_WATCHED_BASELINE === "1";
  const watches = Array.from({ length: 52 }, (_, index): WatchedSearch => ({
    id: index + 1000,
    source: "hitomi",
    query: `artist:performance_${index}`,
    displayName: null,
    folderId: null,
    pausedAt: null,
    intervalMinutes: null,
    notificationMode: "immediate",
    effectiveIntervalMinutes: 15,
    nextCheckAt: "2026-11-16T12:15:00Z",
    revision: 0,
    coverageLimit: 50,
    lastCheckedAt: null,
    lastResultCount: 20,
    seenCount: 20,
    lastNewCount: 20,
    lastFindsAt: null,
    lastAttemptedAt: null,
    lastFailedAt: null,
    lastError: null,
    needsAccount: false,
    lastResults: Array.from({ length: 20 }, (_result, find) => ({
      galleryId: `sample-${index}-${find}`,
      title: `Saved find ${index}-${find}`,
      pageCount: 28,
      url: "https://example.com/gallery",
    })),
  }));
  // Following reads check progress from the Settle tracker's Task list poll.
  let jobsRequests = 0;
  let active = false;
  let activeRequests = 0;
  const listings: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (
      pathname === "/api/watched-searches" ||
      pathname === "/api/watched-search-folders"
    )
      listings.push(pathname);
  });
  // Following asks for the slim listing; Manage watches for the full one.
  await page.route(
    (url) => url.pathname === "/api/watched-searches",
    (route) =>
      route.fulfill({
        json:
          new URL(route.request().url()).searchParams.get("includeResults") ===
          "false"
            ? watches.map(({ lastResults: _, ...watch }) => watch)
            : watches,
      })
  );
  await page.route("**/api/jobs", (route) => {
    jobsRequests++;
    if (!active) return route.fulfill({ json: [] });
    activeRequests++;
    const completed = activeRequests >= 3;
    return route.fulfill({
      json: [
        jobFixture({
          id: 9000,
          type: "check-watched-searches",
          status: completed ? "completed" : "running",
          progressCurrent: completed ? 52 : activeRequests,
          progressTotal: 52,
          result: completed
            ? { newGalleries: 3, failed: 0, processed: 52 }
            : null,
          finishedAt: completed ? new Date().toISOString() : null,
        }),
      ],
    });
  });
  await page.route("**/api/watched-searches/check", (route) => {
    active = true;
    return route.fulfill({ json: { id: 9000 } });
  });
  await page.goto("/");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Home", exact: true })
  ).toBeVisible();
  const session = await page.context().newCDPSession(page);
  // Controlled browser workload, not a claim about real-device speed or Web Vitals.
  await session.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  await session.send("Performance.enable");
  await page.clock.install();
  await page.goto("/downloader?tab=watched");
  const manage = page.getByRole("button", {
    name: "Manage watches (52)",
    exact: true,
  });
  await expect(manage).toBeVisible();
  await expect(page.getByRole("radio", { name: /^Inbox \(/ })).toBeVisible();
  // The Task list's first read lands with the page; only later polling counts as idle work.
  await expect.poll(() => jobsRequests).toBeGreaterThan(0);
  const closed = await page.evaluate(() => ({
    nodes: document.querySelectorAll("*").length,
    savedRows: document.querySelectorAll("[data-watched-search-id]").length,
  }));
  const initialRequests = jobsRequests;
  await page.waitForTimeout(8000);
  const idlePolls = jobsRequests - initialRequests;
  const openStart = Date.now();
  await manage.click();
  const query = page.getByRole("combobox", {
    name: "Watched search query",
    exact: true,
  });
  await expect(query).toBeVisible();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );
  const openMs = Date.now() - openStart;
  const expanded = await page.evaluate(() => ({
    nodes: document.querySelectorAll("*").length,
    savedFinds: document.querySelectorAll(
      'a[href="https://example.com/gallery"]'
    ).length,
  }));
  const report = {
    project: testInfo.project.name,
    phase: baseline ? "before" : "after",
    cpuThrottle: 4,
    watches: 52,
    findsPerWatch: 20,
    closed,
    expanded,
    idlePollsIn8Seconds: idlePolls,
    openMs,
  };
  console.log(`WATCHED_PERFORMANCE ${JSON.stringify(report)}`);
  await testInfo.attach("watched-performance", {
    body: JSON.stringify(report, null, 2),
    contentType: "application/json",
  });
  if (baseline) return;
  expect(closed.savedRows).toBe(0);
  expect(expanded.savedFinds).toBe(0);
  expect(idlePolls).toBe(0);
  const rows = page.locator("[data-watched-search-id]");
  await expect(rows).toHaveCount(52);
  const beforeIdle = listings.length;
  const beforeJobs = jobsRequests;
  await page.clock.fastForward(31_000);
  // The Task tracker still polls. Neither of the two listings should.
  await expect.poll(() => jobsRequests).toBeGreaterThan(beforeJobs);
  expect(listings.slice(beforeIdle)).toEqual([]);
  await expect(rows.first()).toHaveCSS("content-visibility", "auto");
  const siblingChanges = await rows.nth(1).evaluateHandle((sibling) => {
    const changes: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records)
        changes.push(record.attributeName ?? record.type);
    });
    observer.observe(sibling, {
      subtree: true,
      childList: true,
      attributes: true,
    });
    return () => {
      observer.disconnect();
      return changes;
    };
  });
  const finds = page.getByRole("button", {
    name: "Show 20 latest finds for artist:performance_0",
    exact: true,
  });
  await finds.click();
  await expect(
    page.getByRole("link", { name: /Saved find 0-0/ })
  ).toBeVisible();
  expect(
    await page.locator('a[href="https://example.com/gallery"]').count()
  ).toBe(20);
  await page
    .getByRole("button", {
      name: "Hide 20 latest finds for artist:performance_0",
      exact: true,
    })
    .click();
  await expect(
    page.locator('a[href="https://example.com/gallery"]')
  ).toHaveCount(0);
  await rows
    .first()
    .getByRole("button", { name: /^Edit watch/ })
    .click();
  await expect(rows.first().getByLabel("Watch name")).toBeVisible();
  await rows.first().getByRole("button", { name: "Cancel edit" }).click();
  expect(await siblingChanges.evaluate((finish) => finish())).toEqual([]);
  await siblingChanges.dispose();
  expect(listings.slice(beforeIdle)).toEqual([]);
  await page
    .getByRole("dialog", { name: "Manage watches", exact: true })
    .screenshot({ path: testInfo.outputPath("watched-large-list.png") });
  await page.getByRole("button", { name: "Close dialog", exact: true }).click();
  await expect(page.locator("[data-watched-search-id]")).toHaveCount(0);
  await page.getByRole("button", { name: "Check now", exact: true }).click();
  await expect(page.getByText(/Checking \d+ of 52 watches/)).toBeVisible();
  const beforeSettle = listings.length;
  await expect(page.getByText(/^Checked .+ · 3 new/)).toBeVisible({
    timeout: 10_000,
  });
  await expect(
    page.getByRole("button", { name: "Check now", exact: true })
  ).toBeEnabled();
  await expect
    .poll(() => listings.slice(beforeSettle))
    .toContain("/api/watched-searches");
  await page.getByRole("tab", { name: "Search", exact: true }).click();
  const requestsAfterLeaving = jobsRequests;
  await page.waitForTimeout(3000);
  // Idle again, the global Task poll is the only one left, and it is slow.
  expect(jobsRequests).toBe(requestsAfterLeaving);
});
