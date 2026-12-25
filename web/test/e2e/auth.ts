import { expect, type Page } from "@playwright/test";

/**
 * Mint an authenticated session cookie directly on the E2E server without
 * running scrypt or driving the sign-in UI. Dedicated auth specs still exercise
 * the real Sign in / Sign out flow.
 */
export async function authenticate(page: Page): Promise<void> {
  const response = await page.request.post("/__fixture/auth-session");
  expect(response.ok()).toBeTruthy();
}
