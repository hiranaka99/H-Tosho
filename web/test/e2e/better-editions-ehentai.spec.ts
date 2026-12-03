import { expect, test, type Page } from "@playwright/test";
import { downloaderSettings, recommendationSet } from "./fixtures";

const NOTE =
  "E-Hentai limits how fast H-Tosho can send requests. A Better Edition Search shares that limit with downloads, searches and Following, so those are slower while it runs.";

/** What the server's Better Edition Search fixture set up for this browser project. */
interface Fixture {
  libraryId: number;
  series: { ownedTitle: string };
  find: { title: string };
  /** What the stand-in E-Hentai provider answers while an account is saved. */
  ehentaiFind: {
    source: string;
    galleryId: string;
    title: string;
    url: string;
  };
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

async function accountRevision(page: Page): Promise<number> {
  const response = await page.request.get("/api/settings/ehentai");
  expect(response.ok()).toBeTruthy();
  return (await response.json()).revision;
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

test.beforeEach(async ({ page }) => {
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({ json: recommendationSet() })
  );
  await page.route("**/api/settings/downloader", (route) =>
    route.fulfill({ json: downloaderSettings() })
  );
});

test.afterEach(async ({ page }, testInfo) => {
  const cleanup = await page.request.delete(
    `/api/__test/better-editions/${testInfo.project.name}`
  );
  expect(cleanup.ok()).toBeTruthy();
  const removed = await page.request.delete("/api/settings/ehentai", {
    data: { expectedRevision: await accountRevision(page) },
  });
  expect(removed.ok()).toBeTruthy();
});

test("with an E-Hentai account saved, the tab notes the shared request limit, and an E-Hentai find downloads by its own link", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  const project = testInfo.project.name;
  await signIn(page);
  const setUp = await page.request.post(
    `/api/__test/better-editions/${project}`
  );
  expect(setUp.ok()).toBeTruthy();
  const fixture: Fixture = await setUp.json();
  const panel = page.getByRole("tabpanel");
  const library = panel
    .getByRole("group", { name: "Libraries to search for better editions" })
    .getByRole("button", { name: "E2E Doujinshi" });
  const find = panel.getByRole("button", {
    name: "Find better editions",
    exact: true,
  });

  // Without an account E-Hentai is not searched, so nothing is said about it.
  const account = page.waitForResponse("**/api/settings/ehentai");
  await page.goto("/downloader?tab=better-editions");
  await account;
  await expect(library).toBeVisible();
  await expect(panel.getByText(NOTE, { exact: true })).toHaveCount(0);

  // With one saved, the note sits by the button and describes it.
  await saveAccount(page);
  await page.reload();
  await expect(panel.getByText(NOTE, { exact: true })).toBeVisible();
  await library.click();
  await expect(find).toBeEnabled();
  await expect(find).toHaveAccessibleDescription(
    /A Better Edition Search shares that limit with downloads, searches and Following/
  );
  // The note fits a phone: nothing scrolls sideways.
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth <=
        document.documentElement.clientWidth
    )
  ).toBe(true);

  // The search now covers E-Hentai, whose find is listed beside Hitomi's.
  await find.click();
  const status = panel.getByRole("status", { name: "Better Edition Search" });
  await expect(status).toContainText("Better Edition Search running");
  // Hitomi's answer is held back; E-Hentai has its own line and is not skipped.
  await expect(
    status.getByRole("listitem").filter({ hasText: "E-Hentai" })
  ).toContainText("2 of 2 artists, done");
  await page.request.post(`/api/__test/better-editions/${project}/release`);
  const card = panel
    .getByRole("article")
    .filter({ hasText: fixture.ehentaiFind.title });
  await expect(card).toBeVisible({ timeout: 15_000 });
  await expect(
    card.getByText(`Improves on ${fixture.series.ownedTitle}`, { exact: true })
  ).toBeVisible();
  await expect(
    panel.getByRole("article").filter({ hasText: fixture.find.title })
  ).toBeVisible();

  // Its download sends the find's own ExHentai link, whichever site the
  // account selects by then.
  const sent: { source: string; galleryId: string; url?: string }[] = [];
  await page.route("**/api/downloads", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    sent.push(route.request().postDataJSON());
    await route.fulfill({ status: 201, json: { id: 4200, status: "queued" } });
  });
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
  await expect.poll(() => sent.length).toBe(1);
  expect(fixture.ehentaiFind.url).toMatch(/^https:\/\/exhentai\.org\/g\//);
  expect(sent[0]).toMatchObject({
    source: "ehentai",
    galleryId: fixture.ehentaiFind.galleryId,
    url: fixture.ehentaiFind.url,
    allowDuplicate: true,
  });
});
