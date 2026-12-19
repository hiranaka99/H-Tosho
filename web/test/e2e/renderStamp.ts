import type { Locator } from "@playwright/test";

/**
 * Which props object React last committed to an element. A component that
 * renders again hands its elements new props objects, so the stamp changes
 * exactly when the component rendering this element rendered again.
 */
export function renderStamp(locator: Locator): Promise<number> {
  return locator.evaluate((element) => {
    const key = Object.keys(element).find((name) =>
      name.startsWith("__reactProps$")
    );
    if (!key) throw new Error("not rendered by React");
    const props: unknown = Reflect.get(element, key);
    const seen = ((window as { renderStamps?: unknown[] }).renderStamps ??= []);
    if (!seen.includes(props)) seen.push(props);
    return seen.indexOf(props);
  });
}
