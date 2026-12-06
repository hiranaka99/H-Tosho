import assert from "node:assert/strict";
import { test } from "node:test";
import { createSelectionIndicatorManager } from "../src/lib/useSelectionIndicator.js";

test("createSelectionIndicatorManager keeps button observers stable across tab switches and syncs changes", () => {
  const observes: Element[] = [];
  const unobserves: Element[] = [];
  let disconnects = 0;

  const manager = createSelectionIndicatorManager({
    observe: (el) => observes.push(el),
    unobserve: (el) => unobserves.push(el),
    disconnect: () => {
      disconnects++;
    },
  });

  const btn1 = {} as Element;
  const btn2 = {} as Element;
  const btn3 = {} as Element;

  // Initial sync observes each button once.
  manager.syncButtons([btn1, btn2, btn3]);
  assert.deepEqual(observes, [btn1, btn2, btn3]);
  assert.deepEqual(unobserves, []);

  // Re-syncing the same button set (e.g. tab switch without sync or repeat sync) causes 0 extra calls.
  manager.syncButtons([btn1, btn2, btn3]);
  assert.equal(observes.length, 3);
  assert.equal(unobserves.length, 0);

  // Removing btn2 and adding btn4 unobserves only btn2 and observes only btn4.
  const btn4 = {} as Element;
  manager.syncButtons([btn1, btn3, btn4]);
  assert.deepEqual(unobserves, [btn2]);
  assert.deepEqual(observes, [btn1, btn2, btn3, btn4]);

  manager.destroy();
  assert.equal(disconnects, 1);
});
