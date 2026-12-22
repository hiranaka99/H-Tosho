import { expect, type Page } from "@playwright/test";
import { test } from "./webApp";
import { renderStamp } from "./renderStamp";

async function navigate(page: Page, name: string, blocked = false) {
  const toggle = page.getByRole("button", {
    name: "Open navigation",
    exact: true,
  });
  const link = page
    .getByRole("navigation", { name: "Primary navigation" })
    .getByRole("link", { name, exact: true });
  // isVisible() does not wait: right after a reload the shell may not have
  // rendered yet, which would read a mobile layout as desktop.
  await expect(toggle.or(link).filter({ visible: true }).first()).toBeVisible();
  const mobile = await toggle.isVisible();
  if (mobile) await toggle.click();
  const target = await link.getAttribute("href");
  await link.click();
  if (!blocked)
    await expect(page).toHaveURL(
      (url) =>
        url.pathname === target ||
        (target === "/libraries" && url.pathname.startsWith("/libraries/"))
    );
  if (mobile && !blocked) await expect(toggle).toBeVisible(); // Wait for the drawer to close before the next navigation.
}

test.beforeEach(async ({ page }) => {
  // Keep third-party catalog availability independent of local UI checks.
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({
      json: {
        date: "2026-10-12",
        generatedAt: "2026-10-12T00:00:00Z",
        mode: "popular",
        profile: { artists: [], tags: [], series: [], language: null },
        items: [],
        repeatedCount: 0,
        degradedReason: null,
        ownedKeys: [],
        dismissedKeys: [],
      },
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
  await navigate(page, "Libraries");
});

test("a new Home tab starts primary requests during auth and defers secondary reads", async ({
  context,
}) => {
  const tab = await context.newPage();
  const now = Date.now();
  await tab.clock.install({ time: now });
  await tab.clock.pauseAt(now + 1000);
  const requests: string[] = [];
  tab.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/")) requests.push(path);
  });
  const auth = Promise.withResolvers<void>();
  await tab.route("**/api/auth/status", async (route) => {
    await auth.promise;
    await route.continue();
  });
  await tab.route("**/api/home/matches", (route) =>
    route.fulfill({ json: { configured: true, items: [], scan: null } })
  );
  await tab.route("**/api/recommendations", (route) => route.abort());
  try {
    await tab.goto("/");
    await expect
      .poll(() => requests.toSorted())
      .toEqual(["/api/auth/status", "/api/home/matches", "/api/home/updates"]);
  } finally {
    auth.resolve();
  }
  // The shell starts the defer timers. Suspense can keep the skeleton
  // visible until the clock advances even after Home has downloaded.
  await expect(tab.getByRole("main")).toBeVisible();
  // Only the auth reply confirms that gallery features are on.
  await expect.poll(() => requests).toContain("/api/watched-searches/feed");
  await tab.clock.runFor(149);
  expect(requests).not.toContain("/api/jobs");
  expect(requests).not.toContain("/api/series/low-confidence");
  await tab.clock.runFor(500);
  await expect(
    tab.getByRole("heading", { name: "Home", exact: true })
  ).toBeVisible();
  await expect.poll(() => requests).toContain("/api/jobs");
  await expect.poll(() => requests).toContain("/api/series/low-confidence");
  await tab.close();
});

test("old Settings links keep their section on the renamed tab", async ({
  page,
}) => {
  for (const [old, tab, section] of [
    ["general", "Kavita", "library-folders"],
    ["providers", "Sources", "metadata-providers"],
    ["downloader", "Downloads", "downloader"],
    ["downloader", "Sources", "ehentai-account"],
    ["downloader", "Kavita", "library-folders"],
  ]) {
    await page.goto(`/settings?tab=${old}#${section}`);
    await expect(
      page.getByRole("tab", { name: tab, selected: true })
    ).toBeVisible();
    await expect(page).toHaveURL(
      `/settings?tab=${tab.toLowerCase()}#${section}`
    );
    await expect(page.locator(`#${section}`)).toBeVisible();
  }
});

test("Settings keeps hidden drafts mounted without rendering them on tab switches", async ({
  page,
}) => {
  await page.goto("/settings");
  const url = page.locator("#kavita-base-url");
  await url.fill("https://draft.test");
  await expect(
    page.getByRole("region", { name: "Unsaved settings" })
  ).toBeVisible();
  await page.getByRole("tab", { name: "Downloads" }).click();
  await expect(url).toBeHidden();
  const before = await renderStamp(url);
  await page.getByRole("tab", { name: "Notifications" }).click();
  await expect(
    page.getByRole("tab", { name: "Notifications" })
  ).toHaveAttribute("aria-selected", "true");
  expect(await renderStamp(url)).toBe(before);
  await page.getByRole("tab", { name: /Kavita/ }).click();
  await expect(url).toBeVisible();
  await expect(url).toHaveValue("https://draft.test");
});

test("changing Kavita servers clears cached library series before returning to Libraries", async ({
  page,
}) => {
  let server = "a";
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/api/kavita/status", (route) =>
    route.fulfill({
      json: {
        configured: true,
        baseUrl: `https://${server}.test`,
        hasApiKey: true,
      },
    })
  );
  await page.route("**/api/kavita/libraries", (route) =>
    route.fulfill({
      json: [{ id: 7, name: "Manga", seriesCount: 1, matchedCount: 0 }],
    })
  );
  await page.route("**/api/kavita/libraries/7/series", async (route) => {
    if (server === "b")
      await new Promise((resolve) => setTimeout(resolve, 250));
    await route.fulfill({
      json: [
        {
          id: 7,
          name: `Server ${server.toUpperCase()} series`,
          status: "unmatched",
          artists: [],
          tags: [],
        },
      ],
    });
  });
  await page.route("**/api/libraries/7/override", (route) =>
    route.fulfill({ json: { libraryId: 7, priority: [], autoMatch: false } })
  );
  await page.route("**/api/kavita/connection", async (route) => {
    server = "b";
    await route.fulfill({
      json: {
        saved: true,
        connected: true,
        test: "Connected",
        canRestore: false,
        previousBaseUrl: "https://a.test",
      },
    });
  });
  await page.goto("/libraries/7");
  await expect(
    page.getByText("Server A series", { exact: true })
  ).toBeVisible();
  await navigate(page, "Settings");
  await page.locator("#kavita-base-url").fill("https://b.test");
  await page.locator("#kavita-auth-key").fill("key-b");
  const saveBar = page.getByRole("region", { name: "Unsaved settings" });
  await saveBar
    .getByRole("button", { name: "Save changes", exact: true })
    .click();
  await expect(
    saveBar.getByText("All changes saved.", { exact: true })
  ).toBeVisible();
  await expect(page.locator("#kavita-base-url")).toBeEnabled();
  await navigate(page, "Libraries");
  await expect(page.getByText("Server A series", { exact: true })).toHaveCount(
    0
  );
  await expect(
    page.getByText("Server B series", { exact: true })
  ).toBeVisible();
  expect(errors).toEqual([]);
});

test("saving a Kavita connection shows the save's test result without checking Kavita again", async ({
  page,
}) => {
  let statusChecks = 0;
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/api/kavita/status", (route) => {
    statusChecks += 1;
    return route.fulfill({
      json: {
        configured: true,
        baseUrl: "https://a.test",
        hasApiKey: true,
        version: "0.8.0.0",
        error: null,
      },
    });
  });
  await page.route("**/api/kavita/connection", (route) =>
    route.fulfill({
      json: {
        saved: true,
        connected: true,
        test: "Connected (Kavita 0.9.1.0)",
        canRestore: false,
        version: "0.9.1.0",
        error: null,
        previousBaseUrl: "https://a.test",
      },
    })
  );
  await page.goto("/settings");
  const card = page.locator("#kavita-connection");
  await expect(
    card.getByText("Connected · Kavita 0.8.0.0", { exact: true })
  ).toBeVisible();
  const checksBeforeSave = statusChecks;
  await page.locator("#kavita-auth-key").fill("rotated-key");
  const saveBar = page.getByRole("region", { name: "Unsaved settings" });
  await saveBar
    .getByRole("button", { name: "Save changes", exact: true })
    .click();
  await expect(
    saveBar.getByText("All changes saved.", { exact: true })
  ).toBeVisible();
  await expect(
    card.getByText("Connected · Kavita 0.9.1.0", { exact: true })
  ).toBeVisible();
  expect(statusChecks).toBe(checksBeforeSave);
  expect(errors).toEqual([]);
});

test("changing the Kavita address asks for the Auth Key again and says why", async ({
  page,
}) => {
  const saves: unknown[] = [];
  let baseUrl = "https://a.test";
  let restored = false;
  let releaseStatus!: () => void;
  const statusReleased = new Promise<void>((resolve) => {
    releaseStatus = resolve;
  });
  await page.route("**/api/kavita/status", async (route) => {
    if (restored) await statusReleased;
    await route.fulfill({
      json: { configured: true, baseUrl, hasApiKey: true, error: null },
    });
  });
  await page.route("**/api/kavita/connection", async (route) => {
    saves.push(route.request().postDataJSON());
    baseUrl = "https://b.test";
    await route.fulfill({
      json: {
        saved: true,
        connected: false,
        test: "Unauthorized",
        error: "Unauthorized",
        canRestore: true,
        previousBaseUrl: "https://a.test",
      },
    });
  });
  await page.route("**/api/kavita/connection/restore", async (route) => {
    baseUrl = "https://a.test";
    restored = true;
    await route.fulfill({ json: { restored: true, baseUrl } });
  });
  await page.goto("/settings");
  const address = page.locator("#kavita-base-url");
  const key = page.locator("#kavita-auth-key");
  const keepsKey = page.getByText("A key is saved. Leave blank to keep it.");
  const asksForKey = page.getByText(
    "The server address changed, so enter its Auth Key. H-Tosho only sends the saved key to the address it was saved for."
  );
  await expect(address).toHaveValue("https://a.test");
  await expect(keepsKey).toBeVisible();

  // Another spelling of the saved address still uses the saved key.
  await address.fill("https://a.test/");
  await expect(keepsKey).toBeVisible();
  await expect(asksForKey).toHaveCount(0);

  await address.fill("https://b.test");
  await expect(asksForKey).toBeVisible();
  await expect(keepsKey).toHaveCount(0);
  const saveButton = page
    .getByRole("region", { name: "Unsaved settings" })
    .getByRole("button", { name: "Save changes", exact: true });
  await saveButton.click();
  await expect(key).toBeFocused();
  await expect(key).toHaveAttribute("aria-invalid", "true");
  expect(saves).toEqual([]);

  await key.fill("key-b");
  await saveButton.click();
  await expect(
    page.getByText("Saved, but the connection test failed.", { exact: true })
  ).toBeVisible();
  expect(saves).toEqual([{ baseUrl: "https://b.test", apiKey: "key-b" }]);
  await expect(keepsKey).toBeVisible();

  // The previous connection comes back without its key, even before Kavita
  // answers the status check that follows.
  await page
    .getByRole("button", { name: "Revert to previous connection" })
    .click();
  await expect(
    page.getByText("Previous connection restored.", { exact: true })
  ).toBeVisible();
  await expect(address).toHaveValue("https://a.test");
  await expect(key).toHaveValue("");
  await expect(keepsKey).toBeVisible();
  await expect(asksForKey).toHaveCount(0);
  releaseStatus();
  // Nothing is left to save or discard.
  await expect(saveButton).toHaveCount(0);
});

for (const [name, reply, title] of [
  [
    "a move of the same Kavita server",
    { connected: true, test: "Connected (Kavita 0.9.1.0)", error: null },
    "Saved. Connected (Kavita 0.9.1.0).",
  ],
  [
    "a move of the same Kavita server whose test failed",
    { connected: false, test: "Unauthorized", error: "Unauthorized" },
    "Saved, but the connection test failed.",
  ],
] as const)
  test(`${name} says that its records were kept`, async ({ page }) => {
    await page.route("**/api/kavita/connection", (route) =>
      route.fulfill({
        json: {
          saved: true,
          canRestore: !reply.connected,
          version: reply.connected ? "0.9.1.0" : null,
          recordsMoved: true,
          previousBaseUrl: "https://a.test",
          ...reply,
        },
      })
    );
    await page.goto("/settings");
    await page.locator("#kavita-base-url").fill("https://b.test");
    await page.locator("#kavita-auth-key").fill("key");
    await page
      .getByRole("region", { name: "Unsaved settings" })
      .getByRole("button", { name: "Save changes", exact: true })
      .click();
    const card = page.locator("#kavita-connection");
    await expect(card.getByText(title, { exact: true })).toBeVisible();
    await expect(
      card.getByText(
        "H-Tosho recognized the same Kavita server at its new address. Your matches, Protected Fields, library settings and history were kept."
      )
    ).toBeVisible();
  });

/** A saved connection to a.test and an offline b.test, so saving b.test asks whether it is the same server. */
async function changeToUnknownServer(page: Page) {
  const saves: unknown[] = [];
  await page.route("**/api/kavita/status", (route) =>
    route.fulfill({
      json: {
        configured: true,
        baseUrl: "https://a.test",
        hasApiKey: true,
        error: null,
      },
    })
  );
  await page.route("**/api/kavita/connection", (route) => {
    const body = route.request().postDataJSON() as { sameServer?: boolean };
    saves.push(body);
    return route.fulfill({
      json: {
        saved: body.sameServer !== undefined,
        askSameServer: body.sameServer === undefined,
        connected: false,
        test: "fetch failed",
        error: "fetch failed",
        canRestore: body.sameServer !== undefined,
        recordsMoved: body.sameServer,
        previousBaseUrl: "https://a.test",
      },
    });
  });
  await page.goto("/");
  await navigate(page, "Settings");
  await expect(page.locator("#kavita-base-url")).toHaveValue("https://a.test");
  await page.locator("#kavita-base-url").fill("https://b.test");
  await page.locator("#kavita-auth-key").fill("key-b");
  return {
    saves,
    question: page.getByRole("dialog", {
      name: "Is this the same Kavita server?",
    }),
    saveButton: page
      .getByRole("region", { name: "Unsaved settings" })
      .getByRole("button", { name: "Save changes", exact: true }),
  };
}
const unanswered = { baseUrl: "https://b.test", apiKey: "key-b" };

for (const [answer, sameServer] of [
  ["Same server", true],
  ["Different server", false],
] as const)
  test(`an unknown Kavita address asks before saving, and "${answer}" is sent with the save`, async ({
    page,
  }, testInfo) => {
    const { saves, question, saveButton } = await changeToUnknownServer(page);
    await saveButton.click();
    await expect(question).toBeVisible();
    // It names the problem, in case the address is mistyped.
    await expect(question).toContainText("could not reach this address");
    // Each answer says what happens to matches and Protected Fields.
    for (const name of ["Same server", "Different server"])
      await expect(
        question.getByRole("listitem").filter({ hasText: name })
      ).toContainText(/matches.*Protected Fields/i);
    await page.screenshot({
      path: `.impeccable/review/same-server-${testInfo.project.name}.png`,
    });
    expect(saves).toEqual([unanswered]);
    await question.getByRole("button", { name: answer, exact: true }).click();
    await expect(question).toHaveCount(0);
    const card = page.locator("#kavita-connection");
    await expect(
      card.getByText("Saved, but the connection test failed.", { exact: true })
    ).toBeVisible();
    await expect(
      card.getByText(
        "Your matches, Protected Fields, library settings and history moved to the new address."
      )
    ).toHaveCount(sameServer ? 1 : 0);
    expect(saves).toEqual([unanswered, { ...unanswered, sameServer }]);
  });

test("cancelling the same-server question keeps the current connection and the entered values", async ({
  page,
}) => {
  const { saves, question, saveButton } = await changeToUnknownServer(page);
  await saveButton.click();
  await question.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(question).toHaveCount(0);
  await expect(
    page
      .getByRole("region", { name: "Unsaved settings" })
      .getByText(/The current connection is still in use\./)
  ).toBeVisible();
  await expect(page.locator("#kavita-base-url")).toHaveValue("https://b.test");
  await expect(page.locator("#kavita-auth-key")).toHaveValue("key-b");
  expect(saves).toEqual([unanswered]);
  // Saving again asks again.
  await saveButton.click();
  await expect(question).toBeVisible();
});

test("the same-server question works while leaving Settings, and Back cancels it", async ({
  page,
}) => {
  const { saves, question, saveButton } = await changeToUnknownServer(page);
  const guard = page.getByRole("dialog", {
    name: "Save your settings changes?",
  });
  await saveButton.click();
  await expect(question).toBeVisible();
  await page.goBack();
  await expect(question).toHaveCount(0);
  await guard.getByRole("button", { name: "Save & leave" }).click();
  await question
    .getByRole("button", { name: "Same server", exact: true })
    .click();
  await expect(page).not.toHaveURL(/\/settings/);
  expect(saves).toEqual([
    unanswered,
    unanswered,
    { ...unanswered, sameServer: true },
  ]);
});

test("login, lazy page navigation, deep links, theme and logout work", async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await navigate(page, "Settings");
  await expect(
    page.getByRole("heading", { name: "Settings", exact: true })
  ).toBeVisible();
  await page.getByRole("tab", { name: "Account", exact: true }).click();
  await page.getByRole("radio", { name: "Dark", exact: true }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Settings", exact: true })
  ).toBeVisible();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await navigate(page, "Tasks");
  await expect(
    page.getByRole("heading", { name: "Tasks", exact: true })
  ).toBeVisible();
  await page.screenshot({
    path: `.impeccable/review/navigation-tasks-${testInfo.project.name}.png`,
  });
  await navigate(page, "Discover");
  await expect(
    page.getByRole("heading", { name: "Discover galleries", exact: true })
  ).toBeVisible();
  await page.screenshot({
    path: `.impeccable/review/navigation-discover-${testInfo.project.name}.png`,
  });
  await page.getByRole("tab", { name: "Downloads", exact: true }).click();
  await page.reload();
  await expect(
    page.getByRole("tab", { name: "Downloads", exact: true })
  ).toHaveAttribute("aria-selected", "true");
  const toggle = page.getByRole("button", {
    name: "Open navigation",
    exact: true,
  });
  if (await toggle.isVisible()) await toggle.click();
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Sign in", exact: true })
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "How to reset a forgotten password" })
  ).toHaveAttribute("href", /H-Tosho#reset-a-forgotten-password$/);
  expect(
    await page.evaluate(() => localStorage.getItem("h-tosho:auth-hint"))
  ).toBeNull();
  expect(errors).toEqual([]);
});

test("mobile header places the navigation trigger on the left and brand on the right", async ({
  page,
}, testInfo) => {
  const isDesktop = testInfo.project.name === "desktop";
  if (isDesktop) await page.setViewportSize({ width: 768, height: 1024 });
  const header = page.locator("header");
  const toggle = header.getByRole("button", {
    name: "Open navigation",
    exact: true,
  });
  const brandText = header.getByText("H-Tosho", { exact: true });
  const brand = header
    .locator(":scope > div")
    .filter({ has: page.getByText("H-Tosho", { exact: true }) });
  await expect(toggle).toBeVisible();
  await expect(brandText).toBeVisible();

  const headerBox = await header.boundingBox();
  const toggleBox = await toggle.boundingBox();
  const brandBox = await brand.boundingBox();
  expect(headerBox).not.toBeNull();
  expect(toggleBox).not.toBeNull();
  expect(brandBox).not.toBeNull();

  expect(Math.round(toggleBox!.width)).toBeGreaterThanOrEqual(44);
  expect(Math.round(toggleBox!.height)).toBeGreaterThanOrEqual(44);
  expect(toggleBox!.x + toggleBox!.width).toBeLessThanOrEqual(brandBox!.x);
  expect(toggleBox!.x - headerBox!.x).toBeLessThan(headerBox!.width / 4);
  expect(brandBox!.x).toBeGreaterThan(headerBox!.x + headerBox!.width / 2);
  expect(
    headerBox!.x + headerBox!.width - (brandBox!.x + brandBox!.width)
  ).toBeLessThanOrEqual(24);
  expect(
    await header.evaluate((el) => el.scrollWidth <= el.clientWidth)
  ).toBeTruthy();

  await toggle.click();
  const drawer = page.getByRole("dialog", { name: "Navigation", exact: true });
  await expect(drawer).toBeVisible();
  await expect
    .poll(async () => Math.round((await drawer.boundingBox())?.x ?? -1))
    .toBe(0);

  await drawer
    .getByRole("button", { name: "Close navigation", exact: true })
    .click();
  await expect(drawer).toHaveCount(0);
  await expect(page.locator("#app-navigation")).toBeHidden();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toBeFocused();
  if (isDesktop) await page.setViewportSize({ width: 1280, height: 720 });
});

test("unsaved settings can stay, discard, or save before navigating", async ({
  page,
}) => {
  await navigate(page, "Settings");
  const interval = page.getByLabel("Hours between background scans", {
    exact: true,
  });
  const original = await interval.inputValue();
  const changed = original === "13" ? "14" : "13";
  await interval.fill(changed);
  await navigate(page, "Tasks", true);
  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByRole("heading", { name: "Save your settings changes?" })
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Stay", exact: true }).click();
  await expect(interval).toHaveValue(changed);
  await navigate(page, "Tasks", true);
  await dialog.getByRole("button", { name: "Discard", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Tasks", exact: true })
  ).toBeVisible();
  await navigate(page, "Settings");
  await expect(interval).toHaveValue(original);
  await interval.fill(changed);
  await navigate(page, "Tasks", true);
  await dialog
    .getByRole("button", { name: "Save & leave", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Tasks", exact: true })
  ).toBeVisible();
  await navigate(page, "Settings");
  await expect(interval).toHaveValue(changed);
  await page.getByRole("tab", { name: "Notifications", exact: true }).click();
  const toggle = page.getByRole("switch", {
    name: "Enable Discord notifications",
  });
  const checked = await toggle.getAttribute("aria-checked");
  await toggle.click();
  await expect(toggle).toHaveAttribute(
    "aria-checked",
    checked === "true" ? "false" : "true"
  );
});

/** Holds an intercepted settings write long enough for others to start. */
const holdWrite = () => new Promise((resolve) => setTimeout(resolve, 300));

test("Save all overlaps independent sections and writes shared downloader settings one at a time", async ({
  page,
}) => {
  await navigate(page, "Settings");
  let inFlight = 0;
  let downloaderWrites = 0;
  let mostDownloaderWrites = 0;
  let overlapped = false;
  await page.route("**/api/settings/downloader", async (route) => {
    if (route.request().method() !== "PUT") return route.continue();
    inFlight++;
    downloaderWrites++;
    mostDownloaderWrites = Math.max(mostDownloaderWrites, downloaderWrites);
    if (inFlight > 1) overlapped = true;
    await holdWrite();
    const response = await route.fetch();
    inFlight--;
    downloaderWrites--;
    await route.fulfill({ response });
  });
  await page.route("**/api/settings/poll-interval", async (route) => {
    inFlight++;
    if (inFlight > 1) overlapped = true;
    await holdWrite();
    const response = await route.fetch();
    inFlight--;
    await route.fulfill({ response });
  });
  const interval = page.getByLabel("Hours between background scans", {
    exact: true,
  });
  const hours = (await interval.inputValue()) === "15" ? "16" : "15";
  await interval.fill(hours);
  await page.getByRole("tab", { name: "Sources", exact: true }).click();
  const key = page.locator("#nhentai-api-key");
  await expect(key).toBeEnabled();
  const originalKey = await key.inputValue();
  await key.fill("e2e-save-all-key");
  await page.getByRole("tab", { name: "Downloads", exact: true }).click();
  const format = page.getByLabel("Output format", { exact: true });
  await expect(format).toBeEnabled();
  const originalFormat = await format.inputValue();
  const changedFormat = originalFormat === "cbz" ? "folder" : "cbz";
  await format.selectOption(changedFormat);

  const saveBar = page.getByRole("region", { name: "Unsaved settings" });
  await saveBar
    .getByRole("button", { name: "Save changes", exact: true })
    .click();
  await expect(
    saveBar.getByText("All changes saved.", { exact: true })
  ).toBeVisible();
  expect(overlapped).toBe(true);
  expect(mostDownloaderWrites).toBe(1);

  // Both downloader sections kept their change in the one stored record.
  await page.unrouteAll({ behavior: "wait" });
  await page.reload();
  await expect(format).toHaveValue(changedFormat);
  await page.getByRole("tab", { name: "Sources", exact: true }).click();
  await expect(key).toHaveValue("e2e-save-all-key");
  await page.getByRole("tab", { name: "Kavita", exact: true }).click();
  await expect(interval).toHaveValue(hours);

  await page.getByRole("tab", { name: "Sources", exact: true }).click();
  await key.fill(originalKey);
  await page.getByRole("tab", { name: "Downloads", exact: true }).click();
  await format.selectOption(originalFormat);
  await saveBar
    .getByRole("button", { name: "Save changes", exact: true })
    .click();
  await expect(
    saveBar.getByText("All changes saved.", { exact: true })
  ).toBeVisible();
});

test("Save all reports the sections it saved and keeps a failed section to retry", async ({
  page,
}) => {
  await navigate(page, "Settings");
  await page.route("**/api/settings/poll-interval", (route) =>
    route.fulfill({ status: 503, json: { error: "Scans are paused." } })
  );
  const interval = page.getByLabel("Hours between background scans", {
    exact: true,
  });
  const hours = (await interval.inputValue()) === "17" ? "18" : "17";
  await interval.fill(hours);
  const refresh = page.getByLabel("Days between provider update checks", {
    exact: true,
  });
  const days = (await refresh.inputValue()) === "9" ? "10" : "9";
  await refresh.fill(days);

  const saveBar = page.getByRole("region", { name: "Unsaved settings" });
  await saveBar
    .getByRole("button", { name: "Save changes", exact: true })
    .click();
  await expect(
    saveBar.getByText(
      "Saved Provider update checks. Auto-scan interval was not saved. Scans are paused.",
      { exact: false }
    )
  ).toBeVisible();
  await expect(interval).toHaveValue(hours);
  await expect(refresh).toHaveValue(days);

  await expect(
    saveBar.getByRole("button", { name: "Show me", exact: true })
  ).toBeVisible();

  await page.unroute("**/api/settings/poll-interval");
  await saveBar
    .getByRole("button", { name: "Save changes", exact: true })
    .click();
  await expect(
    saveBar.getByText("All changes saved.", { exact: true })
  ).toBeVisible();
  await page.reload();
  await expect(interval).toHaveValue(hours);
  await expect(refresh).toHaveValue(days);
});

test("Settings saves the title language, which starts as English", async ({
  page,
}) => {
  await navigate(page, "Settings");
  await page.getByRole("tab", { name: "Sources", exact: true }).click();
  const language = page.getByLabel("Preferred title", { exact: true });
  await expect(language).toHaveValue("english");
  await expect(language.locator("option")).toHaveText([
    "English",
    "Romaji",
    "Native",
    "Provider's default",
    "Keep current title",
  ]);
  const save = async (value: string) => {
    await language.selectOption(value);
    const saveBar = page.getByRole("region", { name: "Unsaved settings" });
    await saveBar
      .getByRole("button", { name: "Save changes", exact: true })
      .click();
    await expect(
      saveBar.getByText("All changes saved.", { exact: true })
    ).toBeVisible();
    await page.reload();
    await expect(language).toHaveValue(value);
  };
  await save("native");
  await save("keep");
  await save("english");
});

test("Settings tabs mount on first visit, keep drafts, jump to fields across tabs, and clear stale test results on edit", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/api/kavita/connection/test", (route) =>
    route.fulfill({ json: { connected: true, test: "Connected" } })
  );
  await page.route("**/api/settings/notifications/test", (route) =>
    route.fulfill({ json: { discord: "ok" } })
  );
  await navigate(page, "Settings");
  const tab = (name: string) => page.getByRole("tab", { name, exact: true });
  const baseUrl = page.locator("#kavita-base-url");
  await expect(baseUrl).toBeVisible();
  // Other tabs mount on their first visit.
  await expect(page.locator("#notifications")).toHaveCount(0);

  await page
    .getByRole("button", { name: "Test connection", exact: true })
    .click();
  const kavitaPassed = page.getByText("Test passed. Connected.", {
    exact: true,
  });
  await expect(kavitaPassed).toBeVisible();
  const savedBaseUrl = await baseUrl.inputValue();
  await baseUrl.fill("not a server address");
  await expect(kavitaPassed).toHaveCount(0);

  await tab("Notifications").click();
  await expect(page.locator("#notifications")).toBeVisible();
  await expect(
    page.getByRole("tab", { name: /^Kavita\W+unsaved changes$/ })
  ).toBeVisible();
  const discord = page.getByRole("switch", {
    name: "Enable Discord notifications",
  });
  const webhook = page.locator("#discord-webhook");
  if ((await discord.getAttribute("aria-checked")) !== "true")
    await discord.click();
  await webhook.fill("https://discord.test/api/webhooks/1/first");
  await page
    .getByRole("button", { name: "Send test notification", exact: true })
    .click();
  const discordSent = page.getByText("Test notification sent to Discord.", {
    exact: true,
  });
  await expect(discordSent).toBeVisible();
  await webhook.fill("https://discord.test/api/webhooks/1/second");
  await expect(discordSent).toHaveCount(0);

  // Saving with an invalid field on another tab takes the user to that field.
  const saveBar = page.getByRole("region", { name: "Unsaved settings" });
  await saveBar
    .getByRole("button", { name: "Save changes", exact: true })
    .click();
  await expect(page.getByRole("tab", { name: /^Kavita\b/ })).toHaveAttribute(
    "aria-selected",
    "true"
  );
  await expect(baseUrl).toBeFocused();
  await expect(baseUrl).toHaveAttribute("aria-invalid", "true");
  await expect(baseUrl).toHaveValue("not a server address");

  // The visited Notifications panel kept its draft.
  await page.getByRole("tab", { name: /^Notifications\b/ }).click();
  await expect(webhook).toHaveValue(
    "https://discord.test/api/webhooks/1/second"
  );
  await saveBar.getByRole("button", { name: "Discard", exact: true }).click();
  await expect(saveBar).toHaveCount(0);

  // A section link scrolls to and focuses its section once it is visible.
  await page.goto("/settings?tab=kavita#auto-scan");
  await expect(
    page.getByLabel("Hours between background scans", { exact: true })
  ).toBeFocused();
  await expect(baseUrl).toHaveValue(savedBaseUrl);
  expect(errors).toEqual([]);
});

/** The opposite aria-checked value of a switch. */
function flip(value: string | null) {
  return value === "true" ? "false" : "true";
}

test("Metadata Provider switches apply at once, stay independent, and roll back alone", async ({
  page,
}) => {
  let providerReads = 0;
  page.on("request", (request) => {
    if (
      request.method() === "GET" &&
      new URL(request.url()).pathname === "/api/providers"
    )
      providerReads++;
  });
  const held = new Map<string, () => void>();
  const holdPut = (id: string, outcome: "fail" | "save") =>
    page.route(`**/api/providers/${id}`, async (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      await new Promise<void>((release) => held.set(id, release));
      if (outcome === "fail")
        await route.fulfill({
          status: 500,
          json: { error: "Provider settings are locked" },
        });
      else await route.continue();
    });
  await holdPut("anilist", "fail");
  await holdPut("mangadex", "save");

  await navigate(page, "Settings");
  await page.getByRole("tab", { name: "Sources", exact: true }).click();
  const card = page.locator("#metadata-providers");
  const anilist = card.getByRole("switch", { name: "Use AniList" });
  const mangadex = card.getByRole("switch", { name: "Use MangaDex" });
  await expect(anilist).toBeEnabled();
  const anilistBefore = await anilist.getAttribute("aria-checked");
  const mangadexBefore = await mangadex.getAttribute("aria-checked");
  const readsBefore = providerReads;

  // Each switch moves while its own request is still pending.
  await anilist.click();
  await expect(anilist).toHaveAttribute("aria-checked", flip(anilistBefore));
  await expect(anilist).toBeDisabled();
  await expect(mangadex).toBeEnabled();
  await mangadex.click();
  await expect(mangadex).toHaveAttribute("aria-checked", flip(mangadexBefore));
  await expect.poll(() => held.size).toBe(2);

  // AniList fails and returns to its saved state; MangaDex keeps its change.
  held.get("anilist")!();
  await expect(anilist).toHaveAttribute("aria-checked", anilistBefore!);
  await expect(anilist).toBeEnabled();
  await expect(mangadex).toHaveAttribute("aria-checked", flip(mangadexBefore));
  await expect(page.getByText("Could not update AniList")).toBeVisible();
  held.get("mangadex")!();
  await expect(mangadex).toBeEnabled();
  await expect(mangadex).toHaveAttribute("aria-checked", flip(mangadexBefore));

  // A credential save shows the saved state from its own reply.
  const clientId = card.getByLabel("Client ID", { exact: true });
  if (!(await clientId.isVisible()))
    await card.locator("summary").filter({ hasText: "Credentials" }).click();
  await clientId.fill("e2e-client-id");
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(card.getByText("Needs credentials")).toHaveCount(0);
  await expect(clientId).toHaveValue("e2e-client-id");
  expect(providerReads).toBe(readsBefore);

  // Restore the shared server's provider settings for later tests.
  await page.unroute("**/api/providers/mangadex");
  await mangadex.click();
  await expect(mangadex).toHaveAttribute("aria-checked", mangadexBefore!);
  await expect(mangadex).toBeEnabled();
  // MyAnimeList requires a Client ID, so only the API can clear it again.
  const cleared = await page.request.put("/api/providers/myanimelist", {
    data: { credentials: {} },
  });
  expect(cleared.ok()).toBe(true);
});

test("watched Dismiss marks reviewed beside Download and retains reversible History", async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await navigate(page, "Settings");
  const theme = testInfo.project.name === "desktop" ? "Dark" : "Light";
  await page.getByRole("tab", { name: "Account", exact: true }).click();
  await page.getByRole("radio", { name: theme, exact: true }).click();
  await navigate(page, "Discover");
  await page.getByRole("tab", { name: /^Following/ }).click();
  const inbox = page.getByRole("radio", { name: "Inbox (6)", exact: true });
  await expect(inbox).toHaveAttribute("aria-checked", "true");
  const card = page.locator("article").filter({
    has: page.getByRole("button", {
      name: "View details for History gallery 12",
      exact: true,
    }),
  });
  const dismiss = card.getByRole("button", {
    name: "Dismiss History gallery 12",
    exact: true,
  });
  const download = card.getByRole("button", {
    name: /(?:Download|Set output folder before downloading) History gallery 12$/,
    exact: true,
  });
  await expect(dismiss).toBeVisible();
  await expect(download).toBeVisible();
  const dismissBounds = await dismiss.boundingBox();
  const downloadBounds = await download.boundingBox();
  expect(Math.abs(dismissBounds!.y - downloadBounds!.y)).toBeLessThan(2);
  expect(dismissBounds!.x).toBeGreaterThan(downloadBounds!.x);
  await dismiss.evaluate((element) =>
    element.scrollIntoView({ block: "center" })
  );
  await page.mouse.move(0, 0);
  await page.screenshot({
    path: testInfo.outputPath("watched-dismiss.png"),
    fullPage: true,
  });

  let finishReview!: () => void;
  const pausedReview = new Promise<void>((resolve) => {
    finishReview = resolve;
  });
  await page.route("**/api/watched-searches/review", async (route) => {
    await pausedReview;
    await route.fulfill({
      status: 500,
      json: { error: "Review request failed" },
    });
  });
  try {
    // The card leaves Inbox before the server answers.
    await dismiss.click();
    await expect(card).toHaveCount(0);
    await expect(
      page.getByRole("radio", { name: "Inbox (5)", exact: true })
    ).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath("watched-review-pending.png"),
      fullPage: true,
    });
  } finally {
    finishReview();
  }
  // The failed dismissal brings it back.
  await expect(
    page.getByText("Could not update Inbox", { exact: true })
  ).toBeVisible();
  await expect(inbox).toBeVisible();
  await expect(dismiss).toBeEnabled();
  await page.unroute("**/api/watched-searches/review");
  await dismiss.click();
  await expect(
    page.getByRole("radio", { name: "Inbox (5)", exact: true })
  ).toBeVisible();
  await expect(card).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Undo", exact: true })
  ).toBeVisible();
  await page
    .getByRole("radio", { name: "All finds (13)", exact: true })
    .click();
  const dismissedCard = page.locator(
    '[data-gallery-motion-id="hitomi:history-12"]'
  );
  const restore = dismissedCard.getByRole("button", {
    name: "Return History gallery 12 to inbox",
    exact: true,
  });
  await expect(restore).toBeEnabled();
  await expect(dismissedCard).toContainText("Dismissed");
  await page.reload();
  await page
    .getByRole("radio", { name: "All finds (13)", exact: true })
    .click();
  await expect(dismissedCard).toContainText("Dismissed");
  await restore.click();
  await expect(
    page.getByRole("radio", { name: "Inbox (6)", exact: true })
  ).toBeVisible();
  await page.getByRole("radio", { name: "Inbox (6)", exact: true }).click();
  await expect(dismiss).toBeEnabled();
  await expect(
    page.getByRole("button", { name: "Mark reviewed", exact: true })
  ).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("watched queries use full-height autocomplete shared with Search", async ({
  page,
}, testInfo) => {
  const suggestionRequests: { source: string; query: string }[] = [];
  const searchRequests: { source: string; query: string }[] = [];
  const watchRequests: { source: string; query: string }[] = [];
  await page.route("**/api/doujin/suggestions", async (route) => {
    const body = route.request().postDataJSON();
    suggestionRequests.push(body);
    await route.fulfill({
      json: [
        {
          source: body.source,
          name: "Mizu Artist",
          type: "artist",
          count: 42,
          filter:
            body.source === "hitomi"
              ? "artist:mizu_artist"
              : 'artist:"Mizu Artist"',
        },
        {
          source: body.source,
          name: "Mizu Group",
          type: "group",
          count: 12,
          filter:
            body.source === "hitomi"
              ? "group:mizu_group"
              : 'group:"Mizu Group"',
        },
      ],
    });
  });
  await page.route("**/api/doujin/search", async (route) => {
    searchRequests.push(route.request().postDataJSON());
    await route.fulfill({ json: [] });
  });
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/watched-searches"
    )
      watchRequests.push(request.postDataJSON());
  });
  await navigate(page, "Settings");
  await page.getByRole("tab", { name: "Account", exact: true }).click();
  await page
    .getByRole("radio", {
      name: testInfo.project.name === "desktop" ? "Dark" : "Light",
      exact: true,
    })
    .click();
  await navigate(page, "Discover");
  await page.getByRole("tab", { name: /^Following/ }).click();
  await page.getByText(/^Manage watches/).click();
  const form = page.getByRole("form", { name: "Add a watched search" });
  const query = form.getByRole("combobox", { name: "Watched search query" });
  const source = form.getByRole("combobox", { name: "Watched search source" });
  const add = form.getByRole("button", { name: "Add watch", exact: true });
  for (const control of [query, source, add])
    expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expect(
    page.getByText(
      "The first check records existing galleries. Later discoveries appear in Inbox.",
      { exact: true }
    )
  ).toHaveCount(0);
  await expect(
    page.getByText("Unreviewed finds · newest first", { exact: true })
  ).toHaveCount(0);

  await query.fill("language:english mi tag:landscape");
  await query.evaluate((element) =>
    (element as HTMLInputElement).setSelectionRange(19, 19)
  );
  const option = page.getByRole("option", { name: /Mizu Artist/ });
  await expect
    .poll(() => suggestionRequests.at(-1))
    .toEqual({ source: "hitomi", query: "mi" });
  await expect(option).toBeVisible();
  await query.evaluate((element) =>
    element.scrollIntoView({ block: "center" })
  );
  await page.mouse.move(0, 0);
  await page.screenshot({
    path: testInfo.outputPath("watched-autocomplete.png"),
    fullPage: true,
  });
  await query.press("ArrowDown");
  await query.press("Enter");
  await expect(query).toHaveValue(
    "language:english artist:mizu_artist tag:landscape"
  );
  expect(watchRequests).toEqual([]);
  await add.click();
  await expect(query).toHaveValue("");
  expect(watchRequests.at(-1)).toEqual({
    source: "hitomi",
    query: "language:english artist:mizu_artist tag:landscape",
  });

  await source.selectOption("nhentai");
  await query.fill("mi");
  await expect
    .poll(() => suggestionRequests.at(-1))
    .toEqual({ source: "nhentai", query: "mi" });
  await expect(option).toBeVisible();
  if (testInfo.project.name === "mobile") await option.tap();
  else await option.click();
  await expect(query).toHaveValue('artist:"Mizu Artist" ');
  await page
    .getByRole("button", { name: "Clear watched search query", exact: true })
    .click();
  await expect(query).toHaveValue("");
  await query.fill("mi");
  await expect(option).toBeVisible();
  await query.press("Escape");
  await expect(query).toHaveAttribute("aria-expanded", "false");
  await expect(query).toHaveValue("mi");
  await page.getByRole("button", { name: "Close dialog", exact: true }).click();

  await page.getByRole("tab", { name: "Search", exact: true }).click();
  await page.getByRole("radio", { name: "nHentai", exact: true }).click();
  const search = page.getByRole("combobox", {
    name: "Search galleries",
    exact: true,
  });
  await search.fill("mi");
  await expect(option).toBeVisible();
  await search.press("ArrowDown");
  await search.press("Enter");
  await expect(search).toHaveValue('artist:"Mizu Artist" ');
  expect(searchRequests).toEqual([]);
  await search.press("Enter");
  await expect
    .poll(() => searchRequests.at(-1))
    .toMatchObject({ source: "nhentai", query: 'artist:"Mizu Artist"' });
});

test("Watched controls fit each viewport and failed removal can be retried", async ({
  page,
}, testInfo) => {
  const watchQuery = `artist:polish-${testInfo.project.name} language:english tag:a_long_saved_query_for_layout_checks`;
  const created = await page.request.post("/api/watched-searches", {
    data: { source: "hitomi", query: watchQuery },
  });
  expect(created.ok()).toBeTruthy();
  await navigate(page, "Settings");
  await page.getByRole("tab", { name: "Account", exact: true }).click();
  await page
    .getByRole("radio", {
      name: testInfo.project.name === "desktop" ? "Dark" : "Light",
      exact: true,
    })
    .click();
  await navigate(page, "Discover");
  await page.getByRole("tab", { name: /^Following/ }).click();
  for (const control of [
    page.getByRole("button", { name: /^Manage watches/ }),
    page.getByLabel("Filter discoveries by watch"),
    page.getByLabel("Filter discoveries by source"),
    page.getByRole("button", { name: "Select galleries", exact: true }),
    page.getByRole("button", { name: "Check now", exact: true }),
  ])
    expect(
      Math.round((await control.boundingBox())!.height)
    ).toBeGreaterThanOrEqual(44);
  await page
    .locator("main")
    .evaluate((element) => element.scrollTo({ top: 0 }));
  await page.mouse.move(0, 0);
  await page.screenshot({
    path: testInfo.outputPath("watched-polished.png"),
    fullPage: true,
  });
  expect(
    await page
      .locator("main")
      .evaluate((element) => element.scrollWidth <= element.clientWidth)
  ).toBeTruthy();
  if (testInfo.project.name === "desktop") {
    await page.setViewportSize({ width: 768, height: 1024 });
    const navigation = page.locator("#app-navigation");
    await expect(
      page.getByRole("button", { name: "Open navigation", exact: true })
    ).toBeVisible();
    await expect(navigation).toBeHidden();
    await expect(
      page.getByRole("button", { name: /^Manage watches/ })
    ).toBeVisible();
    expect(
      await page
        .locator("main")
        .evaluate((element) => element.scrollWidth <= element.clientWidth)
    ).toBeTruthy();
    await page.screenshot({
      path: testInfo.outputPath("watched-tablet.png"),
      fullPage: true,
    });
    await page.setViewportSize({ width: 1280, height: 720 });
  }
  await page.getByRole("button", { name: /^Manage watches/ }).click();
  const drawer = page.getByRole("dialog", {
    name: "Manage watches",
    exact: true,
  });
  for (const control of [page.getByLabel("Watched search check interval")])
    expect(
      Math.round((await control.boundingBox())!.height)
    ).toBeGreaterThanOrEqual(44);
  const remove = page.getByRole("button", {
    name: `Remove watch ${watchQuery}`,
    exact: true,
  });
  await expect(remove).toBeVisible();
  expect(
    await drawer.evaluate(
      (element) => element.scrollWidth <= element.clientWidth
    )
  ).toBeTruthy();
  await drawer.screenshot({ path: testInfo.outputPath("watched-manage.png") });
  await remove.click();
  const dialog = page.getByRole("dialog", {
    name: "Remove watched search?",
    exact: true,
  });
  let finishDelete!: () => void;
  const pausedDelete = new Promise<void>((resolve) => {
    finishDelete = resolve;
  });
  const removalRoute = /\/api\/watched-searches\/\d+$/;
  await page.route(removalRoute, async (route) => {
    await pausedDelete;
    await route.fulfill({
      status: 500,
      json: { error: "Temporary watch removal failure" },
    });
  });
  try {
    await dialog.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(
      dialog.getByRole("button", { name: "Remove", exact: true })
    ).toBeDisabled();
    await expect(
      dialog.getByRole("button", { name: "Cancel", exact: true })
    ).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
  } finally {
    finishDelete();
  }
  await expect(
    page.getByText("Could not remove watch", { exact: true })
  ).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "Remove", exact: true })
  ).toBeEnabled();
  await expect(dialog).toBeVisible();
  await page.unroute(removalRoute);
  await dialog.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(remove).toHaveCount(0);
  await page.getByRole("button", { name: "Close dialog", exact: true }).click();
  await expect(
    page.getByRole("radio", { name: "All finds (13)", exact: true })
  ).toBeVisible();
});

test("Watched motion preserves drafts, keyboard access and reduced-motion feedback", async ({
  page,
}, testInfo) => {
  await page.route("**/api/watched-searches", async (route) => {
    const response = await route.fetch();
    const watches = await response.json();
    watches[0].lastResults = [
      {
        galleryId: "motion-preview",
        title: "Latest watched find",
        pageCount: 28,
        url: "https://example.com/gallery",
      },
    ];
    await route.fulfill({ response, json: watches });
  });
  await page.route("**/api/doujin/suggestions", (route) =>
    route.fulfill({ json: [] })
  );
  await navigate(page, "Settings");
  await page.getByRole("tab", { name: "Account", exact: true }).click();
  await page
    .getByRole("radio", {
      name: testInfo.project.name === "desktop" ? "Dark" : "Light",
      exact: true,
    })
    .click();
  await navigate(page, "Discover");
  await page.getByRole("tab", { name: /^Following/ }).click();
  const manage = page.getByRole("button", { name: /^Manage watches/ });
  const drawer = page.getByRole("dialog", {
    name: "Manage watches",
    exact: true,
  });
  const close = page.getByRole("button", { name: "Close dialog", exact: true });
  const query = page.getByRole("combobox", {
    name: "Watched search query",
    exact: true,
  });
  await expect(query).toHaveCount(0);
  await manage.focus();
  await manage.press("Enter");
  await expect(query).toBeVisible();
  await query.fill("artist:unsaved-motion-draft");
  await close.click();
  await expect(drawer).toHaveCount(0);
  await expect(manage).toBeFocused();
  await manage.press("Enter");
  await expect(query).toHaveValue("artist:unsaved-motion-draft");
  const finds = page.getByRole("button", {
    name: "Show 1 latest finds for artist:history-test",
    exact: true,
  });
  await finds.click();
  const latest = page.getByRole("link", { name: /Latest watched find/ });
  await expect(latest).toBeVisible();
  await page
    .getByRole("button", {
      name: "Hide 1 latest finds for artist:history-test",
      exact: true,
    })
    .click();
  await expect(latest).toHaveCount(0);
  await finds.click();
  await expect(latest).toBeVisible();
  await drawer.screenshot({
    path: testInfo.outputPath("watched-motion-expanded.png"),
  });
  expect(
    await drawer.evaluate(
      (element) => element.scrollWidth <= element.clientWidth
    )
  ).toBeTruthy();

  await page.emulateMedia({ reducedMotion: "reduce" });
  await close.click();
  await expect(drawer).toHaveCount(0);
  await manage.press("Enter");
  await expect(query).toHaveValue("artist:unsaved-motion-draft");
  await close.click();
  await expect(drawer).toHaveCount(0);
  const card = page
    .locator('[data-gallery-motion-id="hitomi:history-12"]')
    .locator("..");
  let finishReview!: () => void;
  const pausedReview = new Promise<void>((resolve) => {
    finishReview = resolve;
  });
  await page.route("**/api/watched-searches/review", async (route) => {
    await pausedReview;
    await route.fulfill({
      status: 500,
      json: { error: "Temporary review failure" },
    });
  });
  try {
    await card
      .getByRole("button", { name: "Dismiss History gallery 12", exact: true })
      .click();
    // Dismissing is optimistic: the card leaves while the request is held.
    await expect(card).toHaveCount(0);
  } finally {
    finishReview();
  }
  await expect(
    page.getByText("Could not update Inbox", { exact: true })
  ).toBeVisible();
  await expect
    .poll(() =>
      card.evaluate((element) => Number(getComputedStyle(element).opacity))
    )
    .toBe(1);
  await expect(
    card.getByRole("button", {
      name: "Dismiss History gallery 12",
      exact: true,
    })
  ).toBeEnabled();
});

test("Hitomi search preserves exclusions, scoped autocomplete and website sort controls", async ({
  page,
}, testInfo) => {
  const searches: { source: string; query: string; sort?: string }[] = [];
  const suggestions: { source: string; query: string; context?: string }[] = [];
  await page.route("**/api/doujin/suggestions", async (route) => {
    const body = route.request().postDataJSON();
    suggestions.push(body);
    if (body.query === "artist:mi")
      return route.fulfill({
        json: [
          {
            source: body.source,
            name: "Mizu Artist",
            type: "artist",
            filter: "artist:mizu_artist",
            count: 42,
          },
        ],
      });
    // Sort suggestions use the real backend; they require no catalog access.
    if (body.query.startsWith("orderbykey:")) return route.continue();
    return route.fulfill({ json: [] });
  });
  await page.route("**/api/doujin/search", (route) => {
    searches.push(route.request().postDataJSON());
    return route.fulfill({ json: [] });
  });
  await navigate(page, "Discover");
  await page.getByRole("radio", { name: "Hitomi.la", exact: true }).click();
  const search = page.getByRole("combobox", {
    name: "Search galleries",
    exact: true,
  });
  // Enter submits the form only while its Search button is enabled, which it
  // is not while the search before it is still being answered.
  const submitSearch = async () => {
    await expect(
      page.getByRole("button", { name: "Search", exact: true })
    ).toBeEnabled();
    await search.press("Enter");
  };
  const draft = "language:english -artist:mi type:doujinshi";
  await search.fill(draft);
  await search.evaluate(
    (element, position) =>
      (element as HTMLInputElement).setSelectionRange(position, position),
    draft.indexOf("mi") + 2
  );
  await expect(page.getByRole("option", { name: /Mizu Artist/ })).toBeVisible();
  expect(suggestions.at(-1)).toMatchObject({
    source: "hitomi",
    query: "artist:mi",
  });
  await search.press("ArrowDown");
  await search.press("Enter");
  await expect(search).toHaveValue(
    "language:english -artist:mizu_artist type:doujinshi"
  );
  await submitSearch();
  await expect
    .poll(() => searches.at(-1)?.query)
    .toBe("language:english -artist:mizu_artist type:doujinshi");
  const sort = page.getByRole("combobox", {
    name: "Sort results",
    exact: true,
  });
  // The menu shows exactly the Hitomi descriptor's sorts and labels.
  await expect(sort.locator("option")).toHaveText([
    "Newest",
    "Date published",
    "Random",
    "Popular — today",
    "Popular — this week",
    "Popular — this month",
    "Popular — this year",
  ]);
  for (const value of [
    "date-published",
    "random",
    "popular-today",
    "popular-week",
    "popular-month",
    "popular-year",
  ]) {
    await sort.selectOption(value);
    await expect.poll(() => searches.at(-1)?.sort).toBe(value);
  }
  await sort.selectOption("default");
  const directive = "cat orderby:popular orderbykey:";
  await search.fill(directive);
  await expect(
    page.getByRole("listbox").getByRole("option", { name: /month/ })
  ).toBeVisible();
  expect(suggestions.at(-1)).toMatchObject({
    query: "orderbykey:",
    context: directive,
  });
  await search.press("ArrowDown");
  await search.press("ArrowDown");
  await search.press("ArrowDown");
  await search.press("Enter");
  await expect(search).toHaveValue("cat orderby:popular orderbykey:month ");
  await submitSearch();
  await expect
    .poll(() => searches.at(-1)?.query)
    .toBe("cat orderby:popular orderbykey:month");
  await search.fill("cat OR moon -artist:evil orderbydirection:asc");
  await search.press("Escape");
  await submitSearch();
  await expect
    .poll(() => searches.at(-1)?.query)
    .toBe("cat OR moon -artist:evil orderbydirection:asc");
  await page.screenshot({
    path: testInfo.outputPath("hitomi-search.png"),
    fullPage: true,
  });
});

test("a quickly typed single-source draft survives scope switches, submits and reloads", async ({
  page,
}) => {
  const searches: { source: string; query: string }[] = [];
  await page.route("**/api/doujin/suggestions", (route) =>
    route.fulfill({ json: [] })
  );
  await page.route("**/api/doujin/search", (route) => {
    searches.push(route.request().postDataJSON());
    return route.fulfill({ json: { items: [], total: 0 } });
  });
  await navigate(page, "Discover");
  const hitomi = page.getByRole("radio", { name: "Hitomi.la", exact: true });
  const allSources = page.getByRole("radio", {
    name: "All sources",
    exact: true,
  });
  await hitomi.click();
  const search = page.getByRole("combobox", {
    name: "Search galleries",
    exact: true,
  });
  // No pause between typing and the next action: an unsent draft is never dropped.
  await search.pressSequentially("artist:quick_typist");
  await allSources.click();
  await expect(search).toHaveValue("artist:quick_typist");
  await hitomi.click();
  await expect(search).toHaveValue("artist:quick_typist");
  await search.press("End");
  await search.pressSequentially(" language:english");
  await search.press("Enter");
  await expect
    .poll(() => searches.at(-1))
    .toMatchObject({
      source: "hitomi",
      query: "artist:quick_typist language:english",
    });
  await search.pressSequentially(" -tag:draft");
  await expect
    .poll(async () =>
      page.evaluate(
        () =>
          JSON.parse(sessionStorage.getItem("h-tosho:downloader-state") ?? "{}")
            .query
      )
    )
    .toBe("artist:quick_typist language:english -tag:draft");
  await page.reload();
  await expect(search).toHaveValue(
    "artist:quick_typist language:english -tag:draft"
  );
  await search.press("Enter");
  await expect
    .poll(() => searches.at(-1)?.query)
    .toBe("artist:quick_typist language:english -tag:draft");
});

test("Hitomi pages browse the full result count and preserve selections across pages", async ({
  page,
}, testInfo) => {
  const requests: { offset: number; limit: number; query: string }[] = [];
  await page.route("**/api/doujin/suggestions", (route) =>
    route.fulfill({ json: [] })
  );
  await page.route("**/api/doujin/search", (route) => {
    const body = route.request().postDataJSON();
    requests.push(body);
    const total = body.query === "sample" ? 1301 : 2;
    const offset = body.offset ?? 0,
      limit = body.limit ?? 25;
    const items = Array.from(
      { length: Math.max(0, Math.min(limit, total - offset)) },
      (_, index) => ({
        source: "hitomi",
        galleryId: `sample-${offset + index + 1}`,
        title: `Sample gallery ${offset + index + 1}`,
        tags: [],
        artists: [],
        language: "English",
        pageCount: 28,
      })
    );
    return route.fulfill({ json: { items, total } });
  });
  await navigate(page, "Discover");
  await page.getByRole("radio", { name: "Hitomi.la", exact: true }).click();
  const search = page.getByRole("combobox", {
    name: "Search galleries",
    exact: true,
  });
  await search.fill("sample");
  await search.press("Enter");
  await expect(
    page.getByText("Showing 1–25 of 1301 galleries on Hitomi.la", {
      exact: true,
    })
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Select galleries", exact: true })
    .click();
  const first = page.locator('[data-gallery-motion-id="hitomi:sample-1"]');
  await first
    .getByRole("button", { name: "Select Sample gallery 1", exact: true })
    .click();
  const pages = page.getByRole("navigation", { name: "Pages", exact: true });
  await expect(pages.getByRole("spinbutton")).toHaveCount(0);
  await expect(
    pages.getByRole("button", { name: "Go", exact: true })
  ).toHaveCount(0);
  await pages.getByRole("button", { name: "Next", exact: true }).click();
  await expect(
    page.getByText("Showing 26–50 of 1301 galleries on Hitomi.la", {
      exact: true,
    })
  ).toBeVisible();
  await pages.getByRole("button", { name: "Previous", exact: true }).click();
  await expect(
    page.getByText("Showing 1–25 of 1301 galleries on Hitomi.la", {
      exact: true,
    })
  ).toBeVisible();
  await pages.getByRole("button", { name: "53", exact: true }).click();
  await expect(
    page.getByText("Showing 1301–1301 of 1301 galleries on Hitomi.la", {
      exact: true,
    })
  ).toBeVisible();
  expect(requests.at(-1)).toMatchObject({ offset: 1300, limit: 25 });
  await expect(
    pages.getByRole("button", { name: "Next", exact: true })
  ).toBeDisabled();
  await pages.screenshot({
    path: `.impeccable/review/pager-${testInfo.project.name}.png`,
  });
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await pages.screenshot({
    path: `.impeccable/review/pager-${testInfo.project.name}-dark.png`,
  });
  await page.evaluate(() => document.documentElement.classList.remove("dark"));
  const later = page.locator('[data-gallery-motion-id="hitomi:sample-1301"]');
  await expect(later).toBeVisible();
  await later
    .getByRole("button", { name: "Select Sample gallery 1301", exact: true })
    .click();
  const selection = page
    .getByRole("region", { name: "Gallery selection", exact: true })
    .filter({ visible: true });
  // The phone tray keeps its title list collapsed until asked.
  if (
    await selection
      .getByRole("button", { name: "Show list", exact: true })
      .count()
  )
    await selection
      .getByRole("button", { name: "Show list", exact: true })
      .click();
  await expect(
    selection
      .getByRole("list", { name: "Selected galleries", exact: true })
      .getByRole("listitem")
  ).toHaveCount(2);
  await expect(
    selection.getByRole("button", {
      name: "Remove Sample gallery 1 from selection",
      exact: true,
    })
  ).toBeVisible();
  await expect(
    selection.getByRole("button", {
      name: "Remove Sample gallery 1301 from selection",
      exact: true,
    })
  ).toBeVisible();
  await selection.getByRole("button", { name: "Cancel", exact: true }).click();
  await search.fill("different");
  await search.press("Enter");
  await expect(
    page.getByText("2 galleries on Hitomi.la", { exact: true })
  ).toBeVisible();
  expect(requests.at(-1)).toMatchObject({
    query: "different",
    offset: 0,
    limit: 25,
  });
  await expect(
    page.getByRole("region", { name: "Gallery selection", exact: true })
  ).toHaveCount(0);
  await page
    .locator("main")
    .evaluate((element) => element.scrollTo({ top: 0 }));
  await page.screenshot({
    path: testInfo.outputPath("hitomi-paged-search.png"),
    fullPage: true,
  });
});

test("nHentai search keeps quoted exclusions, website sorts and selections across native pages", async ({
  page,
}, testInfo) => {
  const suggestions: { source: string; query: string }[] = [];
  const searches: {
    source: string;
    query: string;
    sort?: string;
    offset: number;
    limit: number;
  }[] = [];
  await page.route("**/api/doujin/suggestions", (route) => {
    const body = route.request().postDataJSON();
    suggestions.push(body);
    return route.fulfill({
      json: body.query.startsWith("artists:")
        ? [
            {
              source: body.source,
              name: "Mizu Artist",
              type: "artist",
              filter: 'artist:"Mizu Artist"',
              count: 42,
            },
          ]
        : [],
    });
  });
  await page.route("**/api/doujin/search", (route) => {
    const body = route.request().postDataJSON();
    searches.push(body);
    const total = 701;
    return route.fulfill({
      json: {
        total,
        items: Array.from(
          { length: Math.min(body.limit, total - body.offset) },
          (_, index) => ({
            source: "nhentai",
            galleryId: `native-${body.offset + index + 1}`,
            title: `Native gallery ${body.offset + index + 1}`,
            tags: [],
            artists: ["Mizu Artist"],
            pageCount: 28,
            language: body.query.includes("language:japanese")
              ? "Japanese"
              : "English",
          })
        ),
      },
    });
  });
  await navigate(page, "Discover");
  await page.getByRole("radio", { name: "nHentai", exact: true }).click();
  const search = page.getByRole("combobox", {
    name: "Search galleries",
    exact: true,
  });
  const draft = '"exact phrase" -artists:"mi" pages:>20';
  await search.fill(draft);
  await search.evaluate(
    (element, caret) =>
      (element as HTMLInputElement).setSelectionRange(caret, caret),
    draft.indexOf("mi") + 2
  );
  await expect(page.getByRole("option", { name: /Mizu Artist/ })).toBeVisible();
  expect(suggestions.at(-1)).toEqual({
    source: "nhentai",
    query: 'artists:"mi',
  });
  await search.press("ArrowDown");
  await search.press("Enter");
  await expect(search).toHaveValue(
    '"exact phrase" -artist:"Mizu Artist" pages:>20'
  );
  await search.press("Enter");
  await expect(
    page.getByText("Showing 1–25 of 701 galleries on nHentai", { exact: true })
  ).toBeVisible();
  expect(searches.at(-1)).toMatchObject({
    source: "nhentai",
    query: '"exact phrase" -artist:"Mizu Artist" pages:>20',
    offset: 0,
    limit: 25,
  });
  const sort = page.getByRole("combobox", {
    name: "Sort results",
    exact: true,
  });
  // The menu shows exactly the nHentai descriptor's sorts and labels,
  // including its monthly ranking.
  await expect(sort.locator("option")).toHaveText([
    "Newest",
    "Popular — all time",
    "Popular — this week",
    "Popular — today",
    "Popular — this month",
  ]);
  for (const value of [
    "popular",
    "popular-week",
    "popular-today",
    "popular-month",
  ]) {
    await sort.selectOption(value);
    await expect.poll(() => searches.at(-1)?.sort).toBe(value);
  }
  await expect(
    page.getByText("Showing 1–25 of 701 galleries on nHentai", { exact: true })
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Select galleries", exact: true })
    .click();
  await page
    .locator('[data-gallery-motion-id="nhentai:native-1"]')
    .getByRole("button", { name: "Select Native gallery 1", exact: true })
    .click();
  const pages = page.getByRole("navigation", { name: "Pages", exact: true });
  await pages.getByRole("button", { name: "29", exact: true }).click();
  await expect(
    page.getByText("Showing 701–701 of 701 galleries on nHentai", {
      exact: true,
    })
  ).toBeVisible();
  expect(searches.at(-1)).toMatchObject({
    source: "nhentai",
    offset: 700,
    limit: 25,
  });
  await page
    .locator('[data-gallery-motion-id="nhentai:native-701"]')
    .getByRole("button", { name: "Select Native gallery 701", exact: true })
    .click();
  const selected = page
    .getByRole("region", { name: "Gallery selection", exact: true })
    .filter({ visible: true });
  if (
    await selected
      .getByRole("button", { name: "Show list", exact: true })
      .count()
  )
    await selected
      .getByRole("button", { name: "Show list", exact: true })
      .click();
  await expect(selected.getByRole("listitem")).toHaveCount(2);
  await expect(
    selected.getByRole("button", {
      name: "Remove Native gallery 1 from selection",
      exact: true,
    })
  ).toBeVisible();
  await selected.getByRole("button", { name: "Cancel", exact: true }).click();
  await search.fill(
    'language:japanese title:"exact phrase" favorites:>=100 uploaded:>1m'
  );
  await search.press("Escape");
  await search.press("Enter");
  await expect
    .poll(() => searches.at(-1)?.query)
    .toBe(
      'language:japanese title:"exact phrase" favorites:>=100 uploaded:>1m'
    );
  await expect(
    page.getByText("Showing 1–25 of 701 galleries on nHentai", { exact: true })
  ).toBeVisible();
  expect(searches.at(-1)?.offset).toBe(0);
  await page
    .locator("main")
    .evaluate((element) => element.scrollTo({ top: 0 }));
  await page.screenshot({
    path: testInfo.outputPath("nhentai-search.png"),
    fullPage: true,
  });
});

test("provider switching translates current queries, reports losses and preserves round trips", async ({
  page,
}, testInfo) => {
  const requests: { source: string; query: string; sort?: string }[] = [];
  await page.route("**/api/doujin/suggestions", (route) =>
    route.fulfill({ json: [] })
  );
  await page.route("**/api/doujin/search", async (route) => {
    requests.push(route.request().postDataJSON());
    await route.fulfill({ json: { items: [], total: 0 } });
  });
  await navigate(page, "Settings");
  await page.getByRole("tab", { name: "Account", exact: true }).click();
  await page
    .getByRole("radio", {
      name: testInfo.project.name === "desktop" ? "Dark" : "Light",
      exact: true,
    })
    .click();
  await navigate(page, "Discover");
  const query = page.getByRole("combobox", {
    name: "Search galleries",
    exact: true,
  });
  const hitomi = page.getByRole("radio", { name: "Hitomi.la", exact: true });
  const nhentai = page.getByRole("radio", { name: "nHentai", exact: true });
  const sort = page.getByRole("combobox", {
    name: "Sort results",
    exact: true,
  });
  await hitomi.click();
  const original = " artist:sample_name -group:other_group language:japanese ";
  await query.fill(original);
  await sort.selectOption("popular-week");
  await query.press("Enter");
  await expect
    .poll(() => requests.at(-1))
    .toMatchObject({
      source: "hitomi",
      query: original.trim(),
      sort: "popular-week",
    });
  await nhentai.click();
  await expect(query).toHaveValue(
    'artist:"sample name" -group:"other group" language:"japanese"'
  );
  await expect
    .poll(() => requests.at(-1))
    .toMatchObject({
      source: "nhentai",
      query: 'artist:"sample name" -group:"other group" language:"japanese"',
      sort: "popular-week",
    });
  await expect(
    page.getByRole("status", { name: "Search query translation" })
  ).toHaveCount(0);
  await hitomi.click();
  await expect(query).toHaveValue(original);
  await nhentai.click();
  const advanced =
    'artists:"New Name" -groups:"Other Group" pages:>20 favorites:>=100 uploaded:<7d';
  await query.fill(advanced);
  const beforeSwitch = requests.length;
  await hitomi.click();
  await expect(query).toHaveValue("artist:new_name -group:other_group");
  const notice = page.getByRole("status", { name: "Search query translation" });
  await expect(notice).toContainText("pages:>20 is unsupported");
  await expect(notice).toContainText("favorites:>=100 is unsupported");
  await expect(notice).toContainText("uploaded:<7d is unsupported");
  await expect(
    page.getByText("Search for galleries", { exact: true })
  ).toBeVisible();
  await expect
    .poll(async () =>
      page.evaluate(
        () =>
          JSON.parse(sessionStorage.getItem("h-tosho:downloader-state") ?? "{}")
            .query
      )
    )
    .toBe("artist:new_name -group:other_group");
  expect(requests).toHaveLength(beforeSwitch);
  await query
    .locator("xpath=ancestor::form/..")
    .screenshot({ path: testInfo.outputPath("provider-translation.png") });
  await page.reload();
  await expect(notice).toContainText("pages:>20 is unsupported");
  await nhentai.click();
  await expect(query).toHaveValue(advanced);
  await expect(sort).toHaveValue("popular-week");
  await expect(notice).toHaveCount(0);
  await hitomi.click();
  await query.fill("artist:latest_name -language:japanese");
  await nhentai.click();
  await expect(query).toHaveValue('artist:"latest name" -language:"japanese"');
  await expect(notice).toHaveCount(0);
  await query.press("Enter");
  await expect
    .poll(() => requests.at(-1))
    .toMatchObject({
      source: "nhentai",
      query: 'artist:"latest name" -language:"japanese"',
    });
});

test("watched provider switching shares translation and retains unsupported filters on return", async ({
  page,
}) => {
  await page.route("**/api/doujin/suggestions", (route) =>
    route.fulfill({ json: [] })
  );
  await navigate(page, "Discover");
  await page.getByRole("tab", { name: /^Following/ }).click();
  await page.getByRole("button", { name: /^Manage watches/ }).click();
  const form = page.getByRole("form", { name: "Add a watched search" });
  const query = form.getByRole("combobox", { name: "Watched search query" });
  const source = form.getByRole("combobox", { name: "Watched search source" });
  await query.fill("artist:sample_name -group:other_group");
  await source.selectOption("nhentai");
  await expect(query).toHaveValue('artist:"sample name" -group:"other group"');
  await query.fill('artists:"New Name" pages:>20');
  await source.selectOption("hitomi");
  await expect(query).toHaveValue("artist:new_name");
  const notice = page.getByRole("status", { name: "Watch query translation" });
  await expect(notice).toContainText("pages:>20 is unsupported");
  await source.selectOption("nhentai");
  await expect(query).toHaveValue('artists:"New Name" pages:>20');
  await expect(notice).toHaveCount(0);
});

test("authenticated download events stream over the upgraded HTTP adapter", async ({
  page,
}) => {
  const snapshot = await page.evaluate(
    () =>
      new Promise<{ type: string; tasks: unknown[] }>((resolve, reject) => {
        const events = new EventSource("/api/downloads/events");
        const timer = setTimeout(() => {
          events.close();
          reject(new Error("No download snapshot received"));
        }, 5000);
        events.addEventListener("message", (event) => {
          clearTimeout(timer);
          events.close();
          resolve(JSON.parse(event.data));
        });
        events.addEventListener("error", () => {
          clearTimeout(timer);
          events.close();
          reject(new Error("Download stream failed"));
        });
      })
  );
  expect(snapshot.type).toBe("snapshot");
  expect(snapshot.tasks).toEqual([]);
});

test("Libraries searches saved tags across pages alongside titles and artists", async ({
  page,
}, testInfo) => {
  const rows = Array.from({ length: 85 }, (_, index) => ({
    id: 5000 + index,
    name:
      index === 84
        ? "Romance title only"
        : `Library book ${String(index + 1).padStart(2, "0")}`,
    status: index % 2 ? "matched" : "unmatched",
    providerId: index % 2 ? "anilist" : null,
    artists: index === 0 ? ["Test Artist"] : [],
    tags:
      index < 60
        ? ["Romance", ...(index === 0 ? ["Slice of Life"] : [])]
        : index === 83
          ? ["Rare Tag"]
          : [],
    dateAdded: "2026-10-01T00:00:00Z",
  }));
  await page.route("**/api/kavita/status", (route) =>
    route.fulfill({
      json: {
        configured: true,
        baseUrl: "http://fixture.invalid",
        hasApiKey: true,
      },
    })
  );
  await page.route("**/api/kavita/libraries", (route) =>
    route.fulfill({
      json: [
        { id: 7, name: "Manga", seriesCount: rows.length, matchedCount: 42 },
      ],
    })
  );
  await page.route("**/api/kavita/libraries/7/series", (route) =>
    route.fulfill({ json: rows })
  );
  await page.route("**/api/libraries/7/override", (route) =>
    route.fulfill({ json: { libraryId: 7, priority: [], autoMatch: false } })
  );
  await page.goto("/libraries/7");
  const query = page.getByRole("textbox", {
    name: "Filter series, artists or tags",
    exact: true,
  });
  const cards = page.locator("[data-library-motion-id]");
  await expect(cards).toHaveCount(40);
  await query.fill("ROMANCE");
  await expect(
    page.getByText("61 of 85 series", { exact: true })
  ).toBeVisible();
  await query.fill("tag:romance");
  await expect(
    page.getByText("60 of 85 series", { exact: true })
  ).toBeVisible();
  const pages = page.getByRole("navigation", { name: "Pages", exact: true });
  await pages.getByRole("button", { name: "2", exact: true }).click();
  await expect(cards).toHaveCount(20);
  await expect(cards.first()).toContainText("Tags · Romance");
  const matchFilter = page.getByRole("group", {
    name: "Filter by match status",
  });
  await matchFilter.getByRole("button", { name: /^Matched\b/ }).click();
  await expect(
    page.getByText("30 of 85 series", { exact: true })
  ).toBeVisible();
  await expect(cards).toHaveCount(30);
  await matchFilter.getByRole("button", { name: /^All\b/ }).click();
  await query.fill('tag:"slice of life"');
  await expect(cards).toHaveCount(1);
  await expect(cards.first()).toContainText("Library book 01");
  await expect(cards.first()).toContainText("Tags · Slice of Life");
  await query.fill("tag:rare");
  await expect(cards).toHaveCount(1);
  await expect(cards.first()).toContainText("Library book 84");
  await expect(cards.first()).toContainText("Tags · Rare Tag");
  await expect(page.getByText("1 of 85 series", { exact: true })).toBeVisible();
  await page.reload();
  await expect(query).toHaveValue("tag:rare");
  await expect(cards).toHaveCount(1);
  await page
    .locator("main")
    .screenshot({ path: testInfo.outputPath("library-tag-search.png") });
  await query.fill("Test Artist");
  await expect(cards).toHaveCount(1);
  await query.fill("tag:missing");
  await expect(
    page.getByText("No matching series", { exact: true })
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Clear filters", exact: true })
    .click();
  await expect(query).toHaveValue("");
  await expect(cards).toHaveCount(40);
  expect(
    await page
      .locator("main")
      .evaluate((element) => element.scrollWidth <= element.clientWidth)
  ).toBeTruthy();
});

test("daily recommendations stay fixed and returning from Libraries restores For you", async ({
  page,
}) => {
  await page.clock.install({ time: new Date("2026-10-12T12:00:00Z") });
  let day = "2026-10-12";
  let reads = 0,
    refreshes = 0;
  let excludedLibraryIds: number[] = [];
  const titles = new Map<string, string>();
  const picks = () => ({
    date: day,
    generatedAt: `${day}T12:00:00Z`,
    mode: "popular",
    profile: { artists: [], tags: [], series: [], language: null },
    repeatedCount: 0,
    degradedReason: null,
    ownedKeys: [],
    dismissedKeys: [],
    items: [
      {
        source: "hitomi",
        galleryId: `${day}-${refreshes}`,
        title: titles.get(day) ?? `Daily pick ${day}`,
        artists: [],
        tags: [],
        reasons: [],
        pageCount: 28,
      },
    ],
  });
  await page.route("**/api/recommendations", async (route) => {
    reads++;
    await route.fulfill({ json: picks() });
  });
  await page.route("**/api/recommendations/refresh", async (route) => {
    refreshes++;
    titles.set(day, "Manually refreshed pick");
    await route.fulfill({ json: picks() });
  });
  await page.route("**/api/recommendations/libraries", (route) =>
    route.fulfill({ json: [{ id: 7, name: "Manga" }] })
  );
  await page.route("**/api/recommendations/settings", async (route) => {
    if (route.request().method() === "POST")
      excludedLibraryIds = route.request().postDataJSON().excludedLibraryIds;
    await route.fulfill({ json: { excludedLibraryIds } });
  });
  await page.route("**/api/downloads/library-matches", (route) =>
    route.fulfill({ json: { reports: [], warnings: [] } })
  );
  await page.route("**/api/doujin/search", (route) =>
    route.fulfill({ json: { items: [], total: 0 } })
  );
  // App startup loads the day's picks while Libraries is still open.
  await page.reload();
  await expect.poll(() => reads).toBe(1);
  await navigate(page, "Discover");
  const recommended = page.getByRole("tab", { name: "For you", exact: true });
  await recommended.click();
  await expect(
    page.getByText("Daily pick 2026-10-12", { exact: true })
  ).toBeVisible();
  await navigate(page, "Libraries");
  await page.clock.fastForward("06:00"); // Beyond both stale and garbage-collection defaults.
  await navigate(page, "Discover");
  await expect(recommended).toHaveAttribute("aria-selected", "true");
  await expect(
    page.getByText("Daily pick 2026-10-12", { exact: true })
  ).toBeVisible();
  await page.evaluate(() => {
    window.dispatchEvent(new Event("offline"));
    window.dispatchEvent(new Event("online"));
    window.dispatchEvent(new Event("focus"));
  });
  await page
    .getByRole("group", { name: "Libraries used for recommendations" })
    .getByRole("button", { name: "Manga", exact: true })
    .click();
  await expect.poll(() => excludedLibraryIds).toEqual([7]);
  await expect(
    page.getByText("Daily pick 2026-10-12", { exact: true })
  ).toBeVisible();
  expect(reads).toBe(1);
  expect(refreshes).toBe(0);
  await page
    .getByRole("button", { name: "Refresh picks", exact: true })
    .click();
  await expect(
    page.getByText("Manually refreshed pick", { exact: true })
  ).toBeVisible();
  expect(refreshes).toBe(1);
  expect(reads).toBe(1);
  // Reopening on the same day reads the same persisted server selection.
  await page.reload();
  await expect(recommended).toHaveAttribute("aria-selected", "true");
  await expect(
    page.getByText("Manually refreshed pick", { exact: true })
  ).toBeVisible();
  expect(reads).toBe(2);
  day = "2026-10-13";
  await page.clock.fastForward("24:00:00");
  await expect(
    page.getByText("Manually refreshed pick", { exact: true })
  ).toBeVisible();
  expect(reads).toBe(2);
  // The new daily set loads only at the next app opening.
  await page.reload();
  await expect(
    page.getByText("Daily pick 2026-10-13", { exact: true })
  ).toBeVisible();
  expect(reads).toBe(3);
  await page.goto("/downloader?source=hitomi&q=artist:sample");
  await expect(
    page.getByRole("tab", { name: "Search", exact: true })
  ).toHaveAttribute("aria-selected", "true");
  await recommended.click();
  await expect(recommended).toHaveAttribute("aria-selected", "true");
  await navigate(page, "Libraries");
  await navigate(page, "Discover");
  await expect(recommended).toHaveAttribute("aria-selected", "true");
  expect(reads).toBe(4); // The explicit full-page deep link is an app opening too.
  expect(refreshes).toBe(1);
});

test("a failed initial recommendation load retries only on an explicit Retry", async ({
  page,
}) => {
  let reads = 0;
  let recover = false;
  await page.route("**/api/recommendations", async (route) => {
    reads++;
    await route.fulfill(
      recover
        ? {
            json: {
              date: "2026-10-12",
              generatedAt: "2026-10-12T12:00:00Z",
              mode: "popular",
              profile: { artists: [], tags: [], series: [], language: null },
              items: [],
              repeatedCount: 0,
              degradedReason: "insufficient-eligible",
              ownedKeys: [],
              dismissedKeys: [],
            },
          }
        : { status: 503, json: { error: "Temporarily unavailable" } }
    );
  });
  await page.reload();
  await expect.poll(() => reads).toBe(1);
  await navigate(page, "Discover");
  await page.getByRole("tab", { name: "For you", exact: true }).click();
  await expect(
    page.getByText("Recommendations failed", { exact: true })
  ).toBeVisible();
  await navigate(page, "Libraries");
  await navigate(page, "Discover");
  await expect(
    page.getByText("Recommendations failed", { exact: true })
  ).toBeVisible();
  expect(reads).toBe(1);
  recover = true;
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(
    page.getByText("No picks available", { exact: true })
  ).toBeVisible();
  expect(reads).toBe(2);
});

const pick = (galleryId: string) => ({
  source: "hitomi",
  galleryId,
  title: `Pick ${galleryId}`,
  artists: [],
  tags: [],
  reasons: [],
  pageCount: 20,
});
const pickSet = (ids: string[]) => ({
  date: "2026-10-12",
  generatedAt: "2026-10-12T12:00:00Z",
  mode: "popular",
  profile: { artists: [], tags: [], series: [], language: null },
  items: ids.map(pick),
  repeatedCount: 0,
  degradedReason: null,
  ownedKeys: [],
  dismissedKeys: [],
});

test("dismissing a recommendation hides it at once and restores it when the server refuses", async ({
  page,
}) => {
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({ json: pickSet(["a", "b"]) })
  );
  await page.route("**/api/recommendations/feedback", (route) =>
    route.fulfill({ json: { liked: [], mutedArtists: [], mutedTags: [] } })
  );
  await page.route("**/api/recommendations/libraries", (route) =>
    route.fulfill({ json: [] })
  );
  await page.route("**/api/recommendations/settings", (route) =>
    route.fulfill({ json: { excludedLibraryIds: [] } })
  );
  const accepted = Promise.withResolvers<void>();
  await page.route("**/api/recommendations/dismiss", async (route) => {
    await accepted.promise;
    await route.fulfill({ json: pickSet(["b", "c"]) });
  });
  await page.reload();
  await navigate(page, "Discover");
  await page.getByRole("tab", { name: "For you", exact: true }).click();

  const dismiss = async (title: string) => {
    await page
      .getByRole("button", { name: `Tune recommendations for ${title}` })
      .click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Don’t recommend this gallery" })
      .click();
  };
  await dismiss("Pick a");
  // The server has not answered yet, but the card and dialog are already gone.
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(page.getByText("Pick a", { exact: true })).toBeHidden();
  await expect(page.getByText("Pick b", { exact: true })).toBeVisible();
  accepted.resolve();
  await expect(page.getByText("Pick c", { exact: true })).toBeVisible();

  const refused = Promise.withResolvers<void>();
  await page.unroute("**/api/recommendations/dismiss");
  await page.route("**/api/recommendations/dismiss", async (route) => {
    await refused.promise;
    await route.fulfill({ status: 400, json: { error: "Server refused" } });
  });
  await dismiss("Pick b");
  await expect(page.getByText("Pick b", { exact: true })).toBeHidden();
  refused.resolve();
  await expect(
    page.getByText("Could not dismiss gallery", { exact: true })
  ).toBeVisible();
  await expect(page.getByText("Pick b", { exact: true })).toBeVisible();
});
