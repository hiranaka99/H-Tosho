import { expect, type Locator } from "@playwright/test";

/** The element's content fits its width, give or take `tolerance` pixels of rounding. */
export async function expectNoSidewaysScroll(locator: Locator, tolerance = 0) {
  expect(
    await locator.evaluate(
      (element) => element.scrollWidth - element.clientWidth
    )
  ).toBeLessThanOrEqual(tolerance);
}
