import { expect, type Page } from "@playwright/test";
import { test } from "./webApp";
import type { WatchedSearch } from "../../../server/src/contracts/following";
import { downloaderSettings } from "./fixtures";

const WARNING =
  "E-Hentai limits how fast H-Tosho can send requests. Each check takes several seconds and shares that limit with downloads and searches, so many E-Hentai watches slow those down.";

async function accountRevision(page: Page): Promise<number> {
  const response = await page.request.get("/api/settings/ehentai");
  expect(response.ok()).toBeTruthy();
  return (await response.json()).revision;
}

test.afterEach(async ({ page }, testInfo) => {
  const cleanup = await page.request.delete(
    `/api/__test/ehentai-following/${testInfo.project.name}`
  );
  expect(cleanup.ok()).toBeTruthy();
  const removed = await page.request.delete("/api/settings/ehentai", {
    data: { expectedRevision: await accountRevision(page) },
  });
  expect(removed.ok()).toBeTruthy();
});

async function watches(page: Page): Promise<WatchedSearch[]> {
  const response = await page.request.get("/api/watched-searches");
  expect(response.ok()).toBeTruthy();
  return response.json();
}

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Home", exact: true })
  ).toBeVisible();
}

async function saveAccount(page: Page) {
  const saved = await page.request.put("/api/settings/ehentai", {
    data: {
      session: { ipb_member_id: "12345", ipb_pass_hash: "abcdef" },
      expectedRevision: await accountRevision(page),
    },
  });
  expect(saved.ok()).toBeTruthy();
}

async function runCheck(page: Page, watchId: number) {
  const response = await page.request.post("/api/watched-searches/check", {
    data: { watchIds: [watchId] },
  });
  expect(response.status()).toBe(202);
  const { id } = await response.json();
  await expect
    .poll(
      async () =>
        (await (await page.request.get(`/api/jobs/${id}`)).json()).job.status,
      { timeout: 15_000 }
    )
    .toBe("completed");
}

test("with an account saved, E-Hentai searches can be watched, with the request-limit warning, and their finds download by their own link", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  const project = testInfo.project.name;
  const query = `artist:e2e-ehentai-${project}`;
  await signIn(page);
  await saveAccount(page);

  // Watch on an E-Hentai search is enabled, with the warning beside it.
  await page.goto(`/downloader?source=ehentai&q=${encodeURIComponent(query)}`);
  await expect(
    page.getByText(`E-Hentai fixture gallery ${project} 0`).first()
  ).toBeVisible();
  const watch = page.getByRole("button", { name: "Watch this search" });
  await expect(watch).toBeEnabled();
  await expect(page.getByText(WARNING, { exact: true })).toBeVisible();
  await watch.click();
  await expect(watch).toHaveAttribute("aria-pressed", "true");
  const created = (await watches(page)).find(
    (item) => item.source === "ehentai" && item.query.startsWith(query)
  );
  expect(created?.query).toBe(`${query} language:"english$"`);

  // The first check seeds silently; the next one finds an ExHentai gallery.
  await runCheck(page, created!.id);
  await runCheck(page, created!.id);

  const sent: { source: string; galleryId: string; url?: string }[] = [];
  await page.route("**/api/settings/downloader", (route) =>
    route.fulfill({
      json: downloaderSettings(),
    })
  );
  await page.route("**/api/downloads/duplicates", (route) =>
    route.fulfill({ json: { reports: [], warnings: [] } })
  );
  await page.route("**/api/downloads/library-matches", (route) =>
    route.fulfill({ json: { reports: [], warnings: [] } })
  );
  await page.route("**/api/downloads", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    sent.push(route.request().postDataJSON());
    await route.fulfill({ status: 201, json: { id: 950, status: "queued" } });
  });
  await page.goto("/downloader?tab=watched");
  await page
    .getByRole("button", {
      name: `Download E-Hentai fixture gallery ${project} 1`,
      exact: true,
    })
    .click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({
    source: "ehentai",
    url: `https://exhentai.org/g/${project === "desktop" ? 93 : 94}00001/abcdef0121/`,
  });

  // The add-watch form offers E-Hentai, and warns only while it is chosen.
  await page.getByRole("button", { name: /^Manage watches/ }).click();
  const form = page.getByRole("form", { name: "Add a watched search" });
  const source = form.getByRole("combobox", { name: "Watched search source" });
  await expect(source.locator("option")).toHaveText([
    "Hitomi.la",
    "nHentai",
    "E-Hentai",
  ]);
  await source.selectOption("ehentai");
  const sheet = page.getByRole("dialog", { name: "Manage watches" });
  await expect(sheet.getByText(WARNING, { exact: true })).toBeVisible();
  await source.selectOption("hitomi");
  await expect(sheet.getByText(WARNING, { exact: true })).toHaveCount(0);
  await source.selectOption("ehentai");
  await expect(sheet.getByText(WARNING, { exact: true })).toBeVisible();
  await form
    .getByRole("combobox", { name: "Watched search query" })
    .fill(`${query}-hand`);
  await form.getByRole("button", { name: "Add watch", exact: true }).click();
  await expect
    .poll(async () => (await watches(page)).map((item) => item.query))
    .toContain(`${query}-hand language:"english$"`);
});

test("without an account, Watch on an E-Hentai search says why it's unavailable and still shows the request-limit warning", async ({
  page,
}, testInfo) => {
  const query = `artist:e2e-ehentai-${testInfo.project.name}`;
  await signIn(page);
  await page.goto(`/downloader?source=ehentai&q=${encodeURIComponent(query)}`);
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
  await signIn(page);
  await saveAccount(page);
  const older = await page.request.post(
    `/api/__test/ehentai-following/${project}/older-watch`
  );
  expect(older.ok()).toBeTruthy();
  await page.goto(`/downloader?source=ehentai&q=${encodeURIComponent(query)}`);
  await expect(
    page.getByText(`E-Hentai fixture gallery ${project} 0`).first()
  ).toBeVisible();
  const watch = page.getByRole("button", { name: "Watch this search" });
  await expect(watch).toHaveAttribute("aria-pressed", "true");
  expect(
    (await watches(page)).filter((item) => item.query.startsWith(query))
  ).toHaveLength(1);
});
