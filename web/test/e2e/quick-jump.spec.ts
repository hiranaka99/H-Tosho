import { openNavigation } from "./navigation";
import { test, expect } from "@playwright/test";
import { authenticate } from "./auth";
import { saveData } from "./chunks";
test.beforeEach(async ({ page }) => {
  await page.addInitScript(saveData);
  await authenticate(page);
  const background = page.waitForResponse("**/api/settings/downloader");
  await page.goto("/");
  await background;
});
test("Quick jump searches locally and opens a Settings section by keyboard", async ({
  page,
}) => {
  const trigger = page.getByRole("button", { name: "Quick jump" });
  const fetched: string[] = [];
  page.on("request", (r) => {
    if (
      /assets\/(Downloader|Settings|Libraries|Jobs)-|api\/settings\/downloader/.test(
        r.url()
      )
    )
      fetched.push(r.url());
  });
  await trigger.click();
  const input = page
    .getByRole("dialog", { name: "Quick jump" })
    .getByRole("combobox");
  await expect(input).toBeFocused();
  await input.fill("zqxzzq");
  await expect(page.getByText(/No destinations/)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await page.keyboard.press("Control+k");
  await expect(input).toHaveValue("");
  await input.fill("title language");
  await expect(
    page.getByRole("option", { name: "Title language" })
  ).toBeVisible();
  expect(fetched).toEqual([]);
  await input.press("Enter");
  await expect(page).toHaveURL(/settings\?tab=sources#title-language/);
  await expect(page.locator("#title-language-choice")).toBeFocused();
  await page.goBack();
  await expect(trigger).toBeVisible();
  await expect(input).toHaveCount(0);
});
test("Quick jump reports a stale lazy chunk", async ({ page }) => {
  await page.route("**/assets/QuickJump-*.js", (r) => r.abort());
  await page.getByRole("button", { name: "Quick jump" }).click();
  await expect(
    page.getByRole("dialog", { name: "H-Tosho was updated" })
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});
test("Feature-off results keep the switch and hide both Downloads destinations", async ({
  page,
}) => {
  await page.route("**/api/auth/status", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), doujinFeatures: "off" },
    });
  });
  await page.reload();
  await page.getByRole("button", { name: "Quick jump" }).click();
  await expect(
    page.getByRole("option", { name: "Doujinshi features" })
  ).toBeVisible();
  await expect(
    page.getByRole("option", { name: /Discover|Download|Following/ })
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  await openNavigation(page);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  await page.keyboard.press("Control+k");
  await expect(page.getByRole("button", { name: "Quick jump" })).toHaveCount(0);
});
test("Quick jump respects a dirty Settings draft and the editor shortcut", async ({
  page,
}) => {
  await page.goto("/settings");
  const interval = page.getByLabel("Hours between background scans", {
    exact: true,
  });
  const value = (await interval.inputValue()) === "13" ? "14" : "13";
  await interval.fill(value);
  await interval.press("Control+k");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const trigger = page.getByRole("button", { name: "Quick jump" });
  await trigger.click();
  const input = page.getByRole("dialog").getByRole("combobox");
  await input.press("Control+s");
  await input.fill("tasks");
  await input.press("Enter");
  await page.getByRole("button", { name: "Stay", exact: true }).click();
  await expect(interval).toHaveValue(value);
  await expect(trigger).toBeFocused();
});
test("Download settings keep tag drafts and reveal invalid collapsed values", async ({
  page,
}) => {
  await page.goto("/settings?tab=downloads");
  const tags = page.getByRole("button", { name: /Content exclusions/ });
  await tags.click();
  const field = page.locator("#hitomi-banned-tags");
  await field.fill("artist:fixture");
  await tags.click();
  await tags.click();
  await expect(field).toHaveValue("artist:fixture");
  const performance = page.getByRole("button", { name: /Performance/ });
  await performance.click();
  const number = page.locator("#download-concurrency");
  await number.fill("99");
  await performance.click();
  await expect(number).toBeHidden();
  await page.getByRole("button", { name: "Show me" }).click();
  await expect(number).toBeFocused();
  await expect(field).toHaveValue("artist:fixture");
});

test("Quick jump can revisit a fragment in the active Settings tab", async ({
  page,
}) => {
  await page.goto("/settings?tab=sources#title-language");
  const target = page.locator("#title-language-choice");
  await expect(target).toBeFocused();
  await page.getByRole("button", { name: "Quick jump" }).click();
  const input = page.getByRole("dialog").getByRole("combobox");
  await input.fill("title language");
  await input.press("Enter");
  await expect(target).toBeFocused();
});
