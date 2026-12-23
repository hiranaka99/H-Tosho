// oxlint-disable-next-line import/no-unassigned-import -- registers the DOM before React loads
import "./dom.ts";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { act, renderHook } from "@testing-library/react";
import { usePagePreviewFrame } from "../src/components/usePagePreviewFrame.ts";

/** Page images under test control: which are loading, in the order asked. */
let loading: FakeImage[] = [];
class FakeImage {
  fetchPriority = "auto";
  naturalWidth = 600;
  naturalHeight = 800;
  src = "";
  private loaded!: () => void;
  decode() {
    loading.push(this);
    return new Promise<void>((resolve) => {
      this.loaded = resolve;
    });
  }
  removeAttribute() {
    loading = loading.filter((image) => image !== this);
  }
  finish() {
    loading = loading.filter((image) => image !== this);
    this.loaded();
  }
}

const pages = Array.from({ length: 12 }, (_, i) => `/page/${i + 1}`);
const pagesLoading = () => loading.map(({ src }) => Number(src.slice(6)));
const finish = (page: number) =>
  act(async () => loading.find(({ src }) => src === `/page/${page}`)?.finish());

function openReader(paced: boolean) {
  return renderHook(
    ({ page }: { page: number }) =>
      usePagePreviewFrame(pages, undefined, page - 1, paced),
    { initialProps: { page: 1 } }
  );
}

beforeEach(() => {
  loading = [];
  Object.assign(globalThis, { Image: FakeImage });
});

void test("on a paced source, skipping ahead asks only for the page on screen, then for its neighbours", async () => {
  const reader = openReader(true);
  assert.deepEqual(pagesLoading(), [1]);
  await finish(1);
  assert.deepEqual(pagesLoading(), [2, 3]);

  for (const page of [2, 3, 4, 5, 6, 7]) reader.rerender({ page });
  assert.deepEqual(pagesLoading(), [7], "skipped pages are dropped");

  await finish(7);
  assert.equal(reader.result.current.displayedPage, 6);
  assert.deepEqual(pagesLoading(), [8, 9, 6]);

  // The next page is already on its way: it keeps its place.
  reader.rerender({ page: 8 });
  assert.deepEqual(pagesLoading(), [8, 9]);
});

void test("other sources load the nearby pages alongside the page on screen", () => {
  const reader = openReader(false);
  assert.deepEqual(pagesLoading(), [1, 2, 3]);
  reader.rerender({ page: 2 });
  assert.deepEqual(pagesLoading(), [1, 2, 3, 4]);
});
