import { expect, type Page } from "@playwright/test";

/** Page helpers shared by the Libraries browser tests. */

/** Picks a library the way the screen offers it: a select on phones, a segmented control otherwise. */
export async function pickLibrary(page: Page, name: string) {
  const picker = page.getByRole("combobox", { name: "Kavita library" });
  const group = page.getByRole("radiogroup", { name: "Kavita library" });
  await expect(picker.or(group).filter({ visible: true })).toHaveCount(1);
  if (await picker.isVisible()) await picker.selectOption({ label: name });
  else await group.getByRole("radio", { name, exact: true }).click();
}

let sentinels = 0;

/**
 * Resolves once every request the page has started so far, including those
 * React starts while committing and running effects for the last action, has
 * reached Playwright's request events. After two frames the page sends one
 * more request, and request events arrive in the order requests start, so a
 * request the test expects not to see is absent for good, with no fixed wait.
 */
export async function requestsSettled(page: Page): Promise<void> {
  const path = `/__requests-settled/${++sentinels}`;
  const seen = page.waitForRequest((request) => request.url().endsWith(path));
  await page.evaluate(
    (sentinel) =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            void fetch(sentinel).catch(() => {});
            resolve();
          })
        )
      ),
    path
  );
  await seen;
}

/**
 * Resolves once no animation that ends is running on the page (endless ones,
 * such as a spinner, are left out) and two more frames have been drawn.
 */
export async function animationsSettled(page: Page): Promise<void> {
  await page.waitForFunction(() =>
    document
      .getAnimations()
      .every(
        (animation) =>
          animation.playState !== "running" ||
          !Number.isFinite(animation.effect?.getComputedTiming().endTime)
      )
  );
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );
}
