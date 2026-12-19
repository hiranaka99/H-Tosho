import type { Locator } from "@playwright/test";

/** Leave each target in the same frame, then let even a leaked intent timer fire. */
export async function sweepTargets(targets: Locator) {
  await targets.evaluateAll((elements) => {
    if (!elements.length) throw new Error("No prefetch targets");
    for (const element of elements) {
      element.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
      element.dispatchEvent(new PointerEvent("pointerout", { bubbles: true }));
    }
  });
  await targets.page().waitForTimeout(200);
  await targets.evaluateAll((elements) => {
    for (const element of elements) {
      if (element instanceof HTMLElement) {
        element.focus({ preventScroll: true });
        element.blur();
      }
    }
  });
  await targets.page().waitForTimeout(200);
}
