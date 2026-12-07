// oxlint-disable-next-line import/no-unassigned-import -- registers the DOM before the module under test
import "./dom.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { onceVisible } from "../src/lib/onceVisible.ts";

const nextFrame = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

void test("acts on the target on the first frame it is rendered and not hidden", async () => {
  document.body.innerHTML = `<div id="panel" hidden><section id="target"></section></div>`;
  const reached: string[] = [];
  onceVisible(
    () => document.getElementById("target"),
    (element) => reached.push(element.id)
  );
  await nextFrame();
  await nextFrame();
  assert.equal(reached.length, 0);

  document.getElementById("panel")?.removeAttribute("hidden");
  await nextFrame();
  await nextFrame();
  assert.deepEqual(reached, ["target"]);
  await nextFrame();
  assert.deepEqual(reached, ["target"]);
});

void test("waits for a target that is not rendered yet, and can be cancelled", async () => {
  document.body.innerHTML = "";
  const reached: string[] = [];
  const cancel = onceVisible(
    () => document.getElementById("late"),
    (element) => reached.push(element.id)
  );
  await nextFrame();
  cancel();
  document.body.innerHTML = `<section id="late"></section>`;
  await nextFrame();
  await nextFrame();
  assert.equal(reached.length, 0);

  onceVisible(
    () => document.getElementById("late"),
    (element) => reached.push(element.id)
  );
  await nextFrame();
  await nextFrame();
  assert.deepEqual(reached, ["late"]);
});
