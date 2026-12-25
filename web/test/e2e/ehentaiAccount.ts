import { expect, type Page } from "@playwright/test";

/** The E-Hentai account of the browser-test server, saved and removed through the real routes. */

async function accountRevision(page: Page): Promise<number> {
  const response = await page.request.get("/api/settings/ehentai");
  expect(response.ok()).toBeTruthy();
  return (await response.json()).revision;
}

export async function saveAccount(page: Page) {
  const saved = await page.request.put("/api/settings/ehentai", {
    data: {
      session: { ipb_member_id: "12345", ipb_pass_hash: "abcdef" },
      expectedRevision: await accountRevision(page),
    },
  });
  expect(saved.ok()).toBeTruthy();
}

export async function removeAccount(page: Page) {
  const removed = await page.request.delete("/api/settings/ehentai", {
    data: { expectedRevision: await accountRevision(page) },
  });
  expect(removed.ok()).toBeTruthy();
}
