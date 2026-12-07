import { expect, test, type Page } from "@playwright/test";

async function navigate(page: Page, name: string) {
  const toggle = page.getByRole("button", {
    name: "Open navigation",
    exact: true,
  });
  const link = page
    .getByRole("navigation", { name: "Primary navigation" })
    .getByRole("link", { name, exact: true });
  await expect(toggle.or(link).filter({ visible: true }).first()).toBeVisible();
  const mobile = await toggle.isVisible();
  if (mobile) await toggle.click();
  const target = await link.getAttribute("href");
  await link.click();
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === target ||
      (target === "/libraries" && url.pathname.startsWith("/libraries/"))
  );
  if (mobile) await expect(toggle).toBeVisible();
}

const untested = { state: "untested", testedAt: null };
// The saved account as the server reports it before any access test.
const savedView = {
  site: "e-hentai",
  revision: 3,
  configured: true,
  hasIgneous: false,
  sessionError: null,
  eHentai: untested,
  exHentai: untested,
};

test.beforeEach(async ({ page }) => {
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({
      json: {
        date: "2026-12-06",
        generatedAt: "2026-12-06T00:00:00Z",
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
});

test("E-Hentai access tests show their results without refetching the account", async ({
  page,
}) => {
  let accountGets = 0;
  const testedModes: string[] = [];
  await page.route("**/api/settings/ehentai", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    accountGets += 1;
    await route.fulfill({ json: savedView });
  });
  await page.route("**/api/settings/ehentai/test", async (route) => {
    const { mode } = route.request().postDataJSON() as { mode: string };
    testedModes.push(mode);
    const testedAt = new Date().toISOString();
    await route.fulfill({
      json:
        mode === "saved"
          ? {
              eHentai: { state: "quota-limited", testedAt },
              exHentai: {
                state: "denied",
                testedAt,
                message: "This account has no ExHentai access.",
              },
              testedAt,
              saved: true,
            }
          : {
              eHentai: { state: "verified", testedAt },
              exHentai: { state: "verified", testedAt },
              testedAt,
              saved: false,
            },
    });
  });

  await page.goto("/settings?tab=sources#ehentai-account");
  const card = page.locator("#ehentai-account");
  const siteRow = (label: string) =>
    card.getByRole("listitem").filter({ hasText: label });
  const eHentaiRow = siteRow("e-hentai.org (public site)");
  const exHentaiRow = siteRow("exhentai.org (ExHentai)");
  await expect(eHentaiRow).toContainText("Untested");
  const loadedGets = accountGets;
  expect(loadedGets).toBeGreaterThan(0);

  // Unsaved cookies: their result shows while the saved account view stays.
  await card.locator("#ehentai-member-id").fill("1234");
  await card.locator("#ehentai-pass-hash").fill("abcd");
  await card
    .getByRole("button", { name: "Test entered cookies", exact: true })
    .click();
  await expect(eHentaiRow).toContainText("Verified");
  await expect(exHentaiRow).toContainText("Verified");
  await expect(card.getByText("Connected", { exact: true })).toBeVisible();
  await expect(card.locator("#ehentai-member-id")).toHaveValue("1234");

  // The saved account: the response is the saved result, applied as is.
  await card.locator("#ehentai-member-id").fill("");
  await card.locator("#ehentai-pass-hash").fill("");
  await card
    .getByRole("button", { name: "Test saved account", exact: true })
    .click();
  await expect(eHentaiRow).toContainText("Quota limited");
  await expect(exHentaiRow).toContainText("Denied");
  await expect(card).toContainText("This account has no ExHentai access.");
  expect(testedModes).toEqual(["draft", "saved"]);
  // A follow-up GET would start as the response settles; give it a moment.
  await page.waitForTimeout(300);
  expect(accountGets).toBe(loadedGets);

  // The saved result lives in the account cache: a remounted card shows it
  // (the draft result is gone) without asking the server again.
  await navigate(page, "Libraries");
  await page.goBack();
  await expect(eHentaiRow).toContainText("Quota limited");
  await expect(exHentaiRow).toContainText("Denied");
  expect(accountGets).toBe(loadedGets);
});
