import { expect, test, type Page, type Route } from "@playwright/test";
import {
  downloadState,
  type DownloadTask,
} from "../../../server/src/contracts/downloads";
import type { DownloadEvent } from "../../src/lib/api/downloads";

function download(
  id: number,
  overrides: Partial<DownloadTask> = {}
): DownloadTask {
  const task: DownloadTask = {
    id,
    source: "hitomi",
    galleryId: String(id),
    sourceUrl: null,
    title: `Gallery ${id}`,
    status: "queued",
    progressCurrent: 0,
    progressTotal: 20,
    speed: null,
    currentFile: null,
    bytesCurrent: 0,
    bytesTotal: 0,
    outputFormat: "cbz",
    outputPath: null,
    mergeFolder: null,
    chapterNumber: null,
    priority: 0,
    phase: null,
    errorMessage: null,
    errorCode: null,
    retryAt: null,
    retryCount: 0,
    attempt: 1,
    revision: 1,
    createdAt: "2026-10-01T10:00:00Z",
    startedAt: null,
    finishedAt: null,
    state: { type: "queued" },
    ...overrides,
  };
  return { ...task, state: downloadState(task) };
}

function completed(id: number): DownloadTask {
  return download(id, {
    status: "completed",
    outputPath: `/downloads/Gallery ${id}.cbz`,
    finishedAt: "2026-10-01T12:00:00Z",
  });
}

async function openManager(page: Page, tasks: DownloadTask[], history = tasks) {
  await page.addInitScript(
    (snapshot: DownloadEvent) => {
      class DownloadStream {
        onmessage?: (event: MessageEvent<string>) => void;
        private send = (event: Event) => {
          if (event instanceof CustomEvent) this.receive(event.detail);
        };

        constructor() {
          window.addEventListener("test-download-frame", this.send);
          queueMicrotask(() => this.receive(snapshot));
        }

        private receive(frame: unknown) {
          this.onmessage?.(
            new MessageEvent("message", { data: JSON.stringify(frame) })
          );
        }

        close() {
          window.removeEventListener("test-download-frame", this.send);
        }
      }
      Object.defineProperty(window, "EventSource", { value: DownloadStream });
    },
    { type: "snapshot" as const, tasks }
  );
  await page.route("**/api/downloads/completed", (route) =>
    route.fulfill({
      json: history
        .filter((task) => task.state.type === "completed")
        .map(({ source, galleryId, title, finishedAt }) => ({
          source,
          galleryId,
          title,
          finishedAt,
        })),
    })
  );
  await page.route("**/api/downloads/library?*", (route) =>
    route.fulfill({ json: {} })
  );
  await page.goto("/downloader?tab=downloads");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("radiogroup", { name: "Show downloads" })
  ).toBeVisible();
}

async function sendFrame(page: Page, frame: DownloadEvent) {
  await page.evaluate((detail) => {
    window.dispatchEvent(new CustomEvent("test-download-frame", { detail }));
  }, frame);
}

test("progress ticks leave settled history sections untouched", async ({
  page,
}) => {
  const live = download(1, { status: "downloading", progressCurrent: 1 });
  await openManager(page, [
    live,
    download(2, { status: "failed" }),
    completed(3),
    download(4, { status: "failed", errorCode: "cancelled" }),
  ]);
  const progress = page.getByRole("progressbar", {
    name: "Download progress for Gallery 1",
  });
  await expect(progress).toHaveAttribute("aria-valuenow", "1");
  const settledHeadings = page.getByRole("heading", {
    name: /^(Needs attention|Completed|Cancelled)\s*,/,
  });
  await expect(settledHeadings).toHaveCount(3);

  // Like the Libraries activity test, compare the props React committed on
  // each section's heading so that an identical repaint is observable.
  const stampHeadings = () =>
    settledHeadings.evaluateAll((headings) => {
      const stamps = headings.map((heading) => {
        const key = Object.keys(heading).find((name) =>
          name.startsWith("__reactProps$")
        );
        if (!key) throw new Error("Missing React props on section heading");
        return { heading, key, props: Reflect.get(heading, key) as unknown };
      });
      Reflect.set(window, "__settledHeadingStamps", stamps);
    });
  const headingsUnchanged = () =>
    page.evaluate(() => {
      const stamps = Reflect.get(window, "__settledHeadingStamps") as {
        heading: Element;
        key: string;
        props: unknown;
      }[];
      return stamps.every(
        ({ heading, key, props }) =>
          heading.isConnected && Reflect.get(heading, key) === props
      );
    });
  // The app shell re-renders once its sidebar status loads after sign-in; wait
  // until the sections hold still on their own before sending progress.
  await expect
    .poll(async () => {
      await stampHeadings();
      await page.waitForTimeout(300);
      return headingsUnchanged();
    })
    .toBe(true);

  await stampHeadings();
  for (const current of [2, 3]) {
    await sendFrame(page, {
      type: "task",
      task: { ...live, progressCurrent: current, revision: current },
    });
    await expect(progress).toHaveAttribute("aria-valuenow", String(current));
  }
  expect(await headingsUnchanged()).toBe(true);
});

test("live downloads stay on the stream after browser reconnect", async ({
  page,
}) => {
  const tasks = [download(1), download(2, { status: "paused" })];
  const requests: string[] = [];
  await page.route("**/api/downloads", (route) => {
    requests.push(route.request().url());
    return route.fulfill({ json: tasks });
  });
  await openManager(page, tasks);
  const rows = page
    .getByRole("region", { name: /^Active/ })
    .getByRole("listitem");
  await expect(rows).toHaveCount(2);
  // Advance past the default freshness interval without waiting for a real disconnect.
  await page.clock.setFixedTime(new Date(Date.now() + 60_000));
  await page.evaluate(() => {
    window.dispatchEvent(new Event("offline"));
    window.dispatchEvent(new Event("online"));
  });
  await sendFrame(page, { type: "task", task: download(3) });
  await expect(rows).toHaveCount(3);
  expect(requests).toEqual([]);
  await expect(rows).toHaveClass([/cv-row/, /cv-row/, /cv-row/]);
});

test("Completed requests import states only for mounted rows as the window moves", async ({
  page,
}) => {
  const history = Array.from({ length: 200 }, (_, index) =>
    completed(200 - index)
  );
  const requested = new Set<number>();
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/downloads/library")
      for (const id of url.searchParams.get("ids")?.split(",") ?? [])
        requested.add(Number(id));
  });
  await openManager(page, history);
  await expect.poll(() => requested.size).toBe(5);
  await page.getByRole("radio", { name: /^Completed/ }).click();
  await expect.poll(() => requested.size).toBeGreaterThan(5);
  expect(requested.size).toBeLessThan(51);
  expect(requested.has(1)).toBe(false);
  // The last window grows after the reader has reached the end.
  await page.route("**/api/downloads/library?*", (route) => {
    const ids =
      new URL(route.request().url()).searchParams.get("ids")?.split(",") ?? [];
    return route.fulfill({
      json: Object.fromEntries(
        ids.map((id) => [
          id,
          {
            state: "imported",
            jobId: Number(id),
            review: false,
            series: [{ id: Number(id), name: `Imported ${id}` }],
          },
        ])
      ),
    });
  });
  await page.getByRole("main").evaluate((scroller) => {
    scroller.scrollTop = scroller.scrollHeight;
  });
  await expect.poll(() => requested.has(1)).toBe(true);
  expect(requested.has(100)).toBe(false);
  await expect(
    page.getByRole("link", { name: "Imported 1", exact: true })
  ).toBeInViewport();
});

test("the end stays visible when the windowed list grows between row measurements", async ({
  page,
}) => {
  await openManager(
    page,
    Array.from({ length: 200 }, (_, index) => completed(200 - index))
  );
  await page.getByRole("radio", { name: /^Completed/ }).click();
  const list = page.locator("[data-windowed]");
  // Jump as soon as the window is mounted, before waiting for row sizes.
  await expect(list).toBeAttached();
  await page.getByRole("main").evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  const last = list.getByText("Gallery 1", { exact: true }).first();
  await expect(last).toBeInViewport();
  // A list layout change can move the end without resizing any measured row.
  await list.evaluate((el) => {
    el.style.paddingTop = "100vh";
    el.style.overflowAnchor = "none";
  });
  await expect(last).toBeInViewport();
});

test("expanded completed history mounts a window and keeps keyboard actions available", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const observers = new WeakSet<ResizeObserver>();
    const stats = { observers: 0, loops: 0 };
    Reflect.set(window, "historyMeasurements", stats);
    window.addEventListener("error", (event) => {
      if (event.message.includes("ResizeObserver loop")) stats.loops++;
    });
    window.ResizeObserver = class extends ResizeObserver {
      override observe(target: Element, options?: ResizeObserverOptions) {
        if (
          target.matches("[data-windowed] > li:not([data-window-gap])") &&
          !observers.has(this)
        ) {
          observers.add(this);
          stats.observers++;
        }
        super.observe(target, options);
      }
    };
  });
  const history = Array.from({ length: 151 }, (_, index) =>
    completed(151 - index)
  );
  await page.route("**/api/downloads/history?*", (route) => {
    const params = new URL(route.request().url()).searchParams;
    const offset = Number(params.get("offset"));
    const limit = Number(params.get("limit"));
    return route.fulfill({
      json: {
        items: history.slice(offset, offset + limit),
        total: history.length,
      },
    });
  });
  await openManager(page, history.slice(0, 51), history);
  await page.getByRole("radio", { name: /^Completed/ }).click();
  const region = page.getByRole("region", { name: /^Completed/ });
  await region
    .getByRole("button", { name: "Load older downloads (100 more)" })
    .click();
  await region
    .getByRole("button", { name: "Load older downloads (50 more)" })
    .click();
  await expect(
    region.getByRole("button", { name: /^Load older downloads/ })
  ).toHaveCount(0);
  const rows = region.getByRole("listitem");
  await expect.poll(() => rows.count()).toBeLessThan(51);

  const oldest = region.getByRole("button", {
    name: "Remove from history: Gallery 1",
    exact: true,
  });
  await expect(oldest).toHaveCount(0);
  await page.getByRole("main").evaluate((scroller) => {
    scroller.scrollTop = scroller.scrollHeight;
  });
  await expect(oldest).toBeInViewport();
  await oldest.focus();
  await oldest.press("Enter");
  const confirm = region.getByRole("group", {
    name: "Confirm removing this download from history",
  });
  await expect(confirm.getByRole("button", { name: "Keep" })).toBeFocused();
  const main = page.getByRole("main");
  for (const fraction of [0.75, 0.5, 0.25, 0, 1]) {
    await main.evaluate(async (scroller, position) => {
      scroller.scrollTop = position * scroller.scrollHeight;
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      );
    }, fraction);
    await expect(confirm.getByRole("button", { name: "Keep" })).toBeFocused();
  }
  await expect(confirm).toBeInViewport();
  expect(
    await page.evaluate(() => Reflect.get(window, "historyMeasurements"))
  ).toEqual({ observers: 1, loops: 0 });
  await page.keyboard.press("Escape");
  await expect(oldest).toBeFocused();
  await page.route("**/api/downloads/1", (route) => {
    expect(route.request().method()).toBe("DELETE");
    history.pop();
    return route.fulfill({ json: { ok: true } });
  });
  await oldest.press("Enter");
  await confirm.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(region).toHaveAccessibleName("Completed , 150 downloads");
  await expect(oldest).toHaveCount(0);
});

/** Holds every matching request until the test answers it, so the screen can be checked before the server replies. */
async function holdRequests(page: Page, url: string | RegExp, method = "POST") {
  const held: Route[] = [];
  await page.route(url, (route) => {
    if (route.request().method() !== method) return route.fallback();
    held.push(route);
    return undefined;
  });
  return {
    count: () => held.length,
    /** Answer the oldest held request. */
    answer: async (
      response: Parameters<Route["fulfill"]>[0] = {
        json: { ok: true },
      }
    ) => {
      await expect.poll(() => held.length).toBeGreaterThan(0);
      const route = held.shift();
      await route?.fulfill(response);
    },
  };
}

const rowAction = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });

test("row controls show their result before the server answers", async ({
  page,
}) => {
  await openManager(page, [
    download(1, { status: "downloading", progressCurrent: 3 }),
    download(2, { status: "paused" }),
    download(3),
    download(4),
    download(5, { status: "failed", errorMessage: "Gallery not found" }),
    completed(6),
  ]);

  const pause = await holdRequests(page, "**/api/downloads/1/pause");
  await rowAction(page, "Pause: Gallery 1").click();
  await expect(rowAction(page, "Resume: Gallery 1")).toBeVisible();
  expect(pause.count()).toBe(1);
  await pause.answer();

  const resume = await holdRequests(page, "**/api/downloads/2/resume");
  await rowAction(page, "Resume: Gallery 2").click();
  await expect(rowAction(page, "Pause: Gallery 2")).toBeVisible();
  expect(resume.count()).toBe(1);
  await resume.answer();

  const active = page.getByRole("region", { name: /^Active/ });
  const prioritize = await holdRequests(page, "**/api/downloads/4/prioritize");
  await rowAction(page, "Move to top of queue: Gallery 4").click();
  await expect(
    active.getByRole("listitem").filter({ hasText: "Next up" })
  ).toContainText("Gallery 4");
  expect(prioritize.count()).toBe(1);
  await prioritize.answer();

  const cancel = await holdRequests(page, "**/api/downloads/3/cancel");
  await rowAction(page, "Cancel download: Gallery 3").click();
  await page
    .getByRole("group", { name: "Confirm cancelling this download" })
    .getByRole("button", { name: "Cancel download", exact: true })
    .click();
  await expect(page.getByRole("region", { name: /^Cancelled/ })).toContainText(
    "Gallery 3"
  );
  expect(cancel.count()).toBe(1);
  await cancel.answer();

  const retry = await holdRequests(page, "**/api/downloads/5/retry");
  await page.getByRole("button", { name: "Retry Gallery 5" }).click();
  await expect(active).toContainText("Gallery 5");
  await expect(
    page.getByRole("region", { name: /^Needs attention/ })
  ).toHaveCount(0);
  expect(retry.count()).toBe(1);
  await retry.answer();

  const remove = await holdRequests(page, "**/api/downloads/6", "DELETE");
  await rowAction(page, "Remove from history: Gallery 6").click();
  await page
    .getByRole("group", { name: "Confirm removing this download from history" })
    .getByRole("button", { name: "Remove", exact: true })
    .click();
  await expect(page.getByRole("region", { name: /^Completed/ })).toHaveCount(0);
  expect(remove.count()).toBe(1);
  await remove.answer();
});

test("bulk controls show their result before the server answers", async ({
  page,
}) => {
  await openManager(page, [
    download(1, { status: "downloading", progressCurrent: 3 }),
    download(2),
    download(3, { status: "failed", errorMessage: "Gallery not found" }),
    download(4, { status: "failed", errorMessage: "Gallery not found" }),
    completed(5),
    download(6, { status: "failed", errorCode: "cancelled" }),
  ]);
  const active = page.getByRole("region", { name: /^Active/ });

  const pauseAll = await holdRequests(page, "**/api/downloads/pause-all");
  await active.getByRole("button", { name: "Pause all" }).click();
  await expect(rowAction(page, "Resume: Gallery 1")).toBeVisible();
  await expect(rowAction(page, "Resume: Gallery 2")).toBeVisible();
  expect(pauseAll.count()).toBe(1);
  await pauseAll.answer({ json: { ok: true, count: 2, ids: [1, 2] } });

  const resumeAll = await holdRequests(page, "**/api/downloads/resume-all");
  await active.getByRole("button", { name: "Resume all" }).click();
  await expect(rowAction(page, "Pause: Gallery 1")).toBeVisible();
  await expect(rowAction(page, "Pause: Gallery 2")).toBeVisible();
  expect(resumeAll.count()).toBe(1);
  await resumeAll.answer({ json: { ok: true, count: 2, ids: [1, 2] } });

  const retryFailed = await holdRequests(page, "**/api/downloads/retry-failed");
  await page.getByRole("button", { name: "Retry all 2" }).click();
  await expect(
    page.getByRole("region", { name: /^Needs attention/ })
  ).toHaveCount(0);
  await expect(active).toContainText("Gallery 3");
  await expect(active).toContainText("Gallery 4");
  expect(retryFailed.count()).toBe(1);
  await retryFailed.answer({ json: { ok: true, count: 2, ids: [3, 4] } });

  const clear = await holdRequests(page, "**/api/downloads/clear-completed");
  await page.getByRole("button", { name: "Clear completed" }).click();
  await page
    .getByRole("group", { name: "Confirm clearing completed downloads" })
    .getByRole("button", { name: "Clear completed" })
    .click();
  await expect(page.getByRole("region", { name: /^Completed/ })).toHaveCount(0);
  expect(clear.count()).toBe(1);
  await clear.answer({ json: { ok: true, removed: 1 } });

  const clearCancelled = await holdRequests(
    page,
    "**/api/downloads/clear-cancelled"
  );
  await page.getByRole("button", { name: "Clear cancelled" }).click();
  await page
    .getByRole("group", { name: "Confirm clearing cancelled downloads" })
    .getByRole("button", { name: "Clear cancelled" })
    .click();
  await expect(page.getByRole("region", { name: /^Cancelled/ })).toHaveCount(0);
  expect(clearCancelled.count()).toBe(1);
  await clearCancelled.answer({ json: { ok: true, removed: 1 } });
});

test("bulk controls put back the downloads the server left alone", async ({
  page,
}) => {
  // The server skips downloads that are still stopping, packing or changed
  // meanwhile, and names the ones it changed.
  await openManager(page, [
    download(1, { status: "downloading", progressCurrent: 3 }),
    download(2),
    download(3, { status: "failed", errorMessage: "Gallery not found" }),
    download(4, { status: "failed", errorMessage: "Gallery not found" }),
  ]);
  const active = page.getByRole("region", { name: /^Active/ });

  const retryFailed = await holdRequests(page, "**/api/downloads/retry-failed");
  await page.getByRole("button", { name: "Retry all 2" }).click();
  await expect(active).toContainText("Gallery 4");
  await retryFailed.answer({ json: { ok: true, count: 1, ids: [3] } });
  await expect(
    page.getByRole("button", { name: "Retry Gallery 4" })
  ).toBeVisible();
  await expect(active).toContainText("Gallery 3");

  const pauseAll = await holdRequests(page, "**/api/downloads/pause-all");
  await active.getByRole("button", { name: "Pause all" }).click();
  await expect(rowAction(page, "Resume: Gallery 1")).toBeVisible();
  await pauseAll.answer({ json: { ok: true, count: 2, ids: [2, 3] } });
  await expect(rowAction(page, "Pause: Gallery 1")).toBeVisible();
  await expect(rowAction(page, "Resume: Gallery 2")).toBeVisible();
  await expect(rowAction(page, "Resume: Gallery 3")).toBeVisible();

  const pause = await holdRequests(page, "**/api/downloads/1/pause");
  await rowAction(page, "Pause: Gallery 1").click();
  await pause.answer();
  const resumeAll = await holdRequests(page, "**/api/downloads/resume-all");
  await active.getByRole("button", { name: "Resume all" }).click();
  await expect(rowAction(page, "Pause: Gallery 2")).toBeVisible();
  await resumeAll.answer({ json: { ok: true, count: 1, ids: [1] } });
  await expect(rowAction(page, "Pause: Gallery 1")).toBeVisible();
  await expect(rowAction(page, "Resume: Gallery 2")).toBeVisible();
  await expect(rowAction(page, "Resume: Gallery 3")).toBeVisible();
});

test("a rejected control puts the queue and history back and says why", async ({
  page,
}) => {
  await openManager(page, [
    download(1, { status: "downloading", progressCurrent: 3 }),
    completed(2),
  ]);
  const completedRegion = page.getByRole("region", { name: /^Completed/ });

  const pause = await holdRequests(page, "**/api/downloads/1/pause");
  await rowAction(page, "Pause: Gallery 1").click();
  await expect(rowAction(page, "Resume: Gallery 1")).toBeVisible();
  await pause.answer({
    status: 409,
    json: { error: "This download cannot pause right now" },
  });
  await expect(rowAction(page, "Pause: Gallery 1")).toBeVisible();
  await expect(
    page.getByRole("alert").filter({ hasText: "Download action failed" })
  ).toContainText("This download cannot pause right now");

  const remove = await holdRequests(page, "**/api/downloads/2", "DELETE");
  await rowAction(page, "Remove from history: Gallery 2").click();
  await page
    .getByRole("group", { name: "Confirm removing this download from history" })
    .getByRole("button", { name: "Remove", exact: true })
    .click();
  await expect(completedRegion).toHaveCount(0);
  await remove.answer({
    status: 409,
    json: { error: "This download is still stopping. Try again in a moment." },
  });
  await expect(completedRegion).toHaveAccessibleName("Completed , 1 download");
  await expect(
    page.getByRole("alert").filter({ hasText: "Could not remove download" })
  ).toContainText("still stopping");
});

test("a download that settles while a control is in flight is reported when the control settles", async ({
  page,
}) => {
  const live = download(1, { status: "downloading", progressCurrent: 19 });
  await openManager(page, [live]);
  const pause = await holdRequests(page, "**/api/downloads/1/pause");
  await rowAction(page, "Pause: Gallery 1").click();
  await expect(rowAction(page, "Resume: Gallery 1")).toBeVisible();

  // It finished before the server read the pause, which it then refuses.
  await sendFrame(page, {
    type: "task",
    task: { ...completed(1), progressCurrent: 20, revision: 2 },
  });
  await pause.answer({
    status: 409,
    json: { error: "This download cannot pause right now" },
  });
  await expect(
    page.getByRole("status").filter({ hasText: "Download complete" })
  ).toContainText("Gallery 1");
});

test("a download with a control in flight takes no other control until it settles", async ({
  page,
}) => {
  const live = download(1, { status: "downloading", progressCurrent: 3 });
  await openManager(page, [live]);
  const pauseOrResume = await holdRequests(
    page,
    /\/api\/downloads\/1\/(pause|resume)$/
  );
  await rowAction(page, "Pause: Gallery 1").click();
  const resume = rowAction(page, "Resume: Gallery 1");
  await expect(resume).toBeDisabled();

  // A progress tick the server sent before it paused moves the counters only.
  await sendFrame(page, {
    type: "task",
    task: { ...live, progressCurrent: 4, revision: 2 },
  });
  await expect(
    page.getByText("Paused at 4 of 20 pages", { exact: false })
  ).toBeVisible();
  await resume.dispatchEvent("click");
  expect(pauseOrResume.count()).toBe(1);

  await sendFrame(page, {
    type: "task",
    task: download(1, {
      status: "paused",
      progressCurrent: 4,
      revision: 3,
    }),
  });
  await pauseOrResume.answer();
  await expect(resume).toBeEnabled();
  await resume.click();
  await expect(rowAction(page, "Pause: Gallery 1")).toBeVisible();
  expect(pauseOrResume.count()).toBe(1);
  await pauseOrResume.answer();
});

test("Remove and Clear take history entries out without refetching completed downloads while the stream is live", async ({
  page,
}) => {
  const history = Array.from({ length: 8 }, (_, index) => completed(8 - index));
  await page.route("**/api/downloads/history?*", (route) => {
    const params = new URL(route.request().url()).searchParams;
    const offset = Number(params.get("offset"));
    const limit = Number(params.get("limit"));
    return route.fulfill({
      json: {
        items: history.slice(offset, offset + limit),
        total: history.length,
      },
    });
  });
  const fetched: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (
      request.method() === "GET" &&
      (pathname === "/api/downloads/completed" ||
        pathname === "/api/downloads/history")
    )
      fetched.push(pathname);
  });
  await openManager(page, history.slice(0, 3), history);
  await page.getByRole("radio", { name: /^Completed/ }).click();
  const region = page.getByRole("region", { name: /^Completed/ });
  await region
    .getByRole("button", { name: "Load older downloads (5 more)" })
    .click();
  await expect(region.getByRole("listitem")).toHaveCount(8);
  const settledFetches = fetched.length;

  // One entry from the live list and one from a loaded history page.
  for (const id of [7, 2]) {
    const remove = await holdRequests(page, `**/api/downloads/${id}`, "DELETE");
    await rowAction(page, `Remove from history: Gallery ${id}`).click();
    await page
      .getByRole("group", {
        name: "Confirm removing this download from history",
      })
      .getByRole("button", { name: "Remove", exact: true })
      .click();
    await expect(
      rowAction(page, `Remove from history: Gallery ${id}`)
    ).toHaveCount(0);
    await sendFrame(page, { type: "removed", ids: [id] });
    await remove.answer();
  }
  await expect(region).toHaveAccessibleName("Completed , 6 downloads");

  const clear = await holdRequests(page, "**/api/downloads/clear-completed");
  await region.getByRole("button", { name: "Clear completed" }).click();
  await page
    .getByRole("group", { name: "Confirm clearing completed downloads" })
    .getByRole("button", { name: "Clear completed" })
    .click();
  await sendFrame(page, { type: "removed", ids: [8, 6, 5, 4, 3, 1] });
  await clear.answer({ json: { ok: true, removed: 6 } });
  await expect(region).toHaveCount(0);
  await page.waitForTimeout(300);
  expect(fetched.slice(settledFetches)).toEqual([]);
});
