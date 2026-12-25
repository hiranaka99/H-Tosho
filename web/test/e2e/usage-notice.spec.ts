import { expect } from "@playwright/test";
import { test } from "./webApp";
import path from "node:path";
import { startApp } from "../../../server/test/helpers/startApp";

test.describe.configure({ mode: "serial" });

// The isolated server runs no schedulers. Exercise the default setup even
// when the developer's environment disables usage reports.
delete process.env.DO_NOT_TRACK;

for (const action of ["Dismiss", "Turn off"]) {
  test(`Home remembers ${action} for anonymous usage reports`, async ({
    page,
  }, testInfo) => {
    const app = await startApp(
      testInfo.outputPath("data"),
      path.resolve("dist")
    );
    try {
      await page.route(
        (url) => url.pathname.startsWith("/api/recommendations"),
        (route) => route.abort()
      );
      await page.goto(app.origin);
      await expect(
        page.getByText(/Anonymous usage reports are on/)
      ).toBeVisible();
      await page.getByLabel("Username", { exact: true }).fill("reader");
      await page
        .getByLabel("Password", { exact: true })
        .fill("example password");
      await page.getByLabel("Confirm password").fill("example password");
      await page.getByRole("button", { name: "Create account" }).click();
      const shown = page.waitForResponse("**/api/settings/usage-notice");
      await page.getByRole("button", { name: "Keep off" }).click();
      const notice = page.getByRole("region", {
        name: "Anonymous usage reports are on",
      });
      await expect(notice).toBeInViewport();
      await expect(notice).toContainText("random ID");
      await expect(
        notice.getByRole("link", { name: /Full list/ })
      ).toHaveAttribute(
        "href",
        "https://github.com/hiranaka99/H-Tosho#anonymous-usage-data"
      );
      expect((await shown).ok()).toBe(true);
      await notice.getByRole("button", { name: action }).click();
      await expect(notice).toBeHidden();
      const refreshed = page.waitForResponse("**/api/settings");
      await page.reload();
      expect((await refreshed).ok()).toBe(true);
      await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
      await expect(notice).toBeHidden();
      await page.goto(new URL("/settings?tab=account", app.origin).href);
      const toggle = page.getByRole("switch", {
        name: "Send anonymous usage data",
      });
      await expect(toggle).toBeVisible();
      await expect(toggle).toBeChecked({ checked: action === "Dismiss" });
    } finally {
      await app.stop();
    }
  });
}
