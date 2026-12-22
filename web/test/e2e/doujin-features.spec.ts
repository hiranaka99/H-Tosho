import { expect, test } from "@playwright/test";
import path from "node:path";
import { startApp } from "../../../server/test/helpers/startApp";

test("after account creation, ask once about adult content and remember changes in Sources", async ({
  page,
}, testInfo) => {
  // The shared browser server already has an account. Only this test needs
  // a fresh installation, with no scheduled work or download workers.
  const app = await startApp(testInfo.outputPath("data"), path.resolve("dist"));
  try {
    await page.goto(app.origin + "/settings?tab=sources");
    await page.getByLabel("Username", { exact: true }).fill("reader");
    await page.getByLabel("Password", { exact: true }).fill("example password");
    await page.getByLabel("Confirm password").fill("example password");
    await page.getByRole("button", { name: "Create account" }).click();
    const question = page.getByRole("heading", {
      name: "Use doujinshi features?",
    });
    await expect(question).toBeVisible();
    await expect(page.getByText(/adult content/)).toBeVisible();
    await page.getByRole("button", { name: "Keep off" }).click();
    const toggle = page.getByRole("switch", { name: "Doujinshi features" });
    await expect(toggle).toBeVisible();
    await expect(toggle).not.toBeChecked();
    await page.reload();
    await expect(toggle).toBeVisible();
    await expect(toggle).not.toBeChecked();
    await expect(question).toBeHidden();
    await toggle.click();
    await expect(toggle).toBeChecked();
    await page.reload();
    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect(toggle).not.toBeChecked();
  } finally {
    await app.stop();
  }
});
