import { expect, test, type Page } from "@playwright/test";
import {
  downloadState,
  type DownloadTask,
} from "../../../server/src/contracts/downloads";
import type { DownloadEvent } from "../../src/lib/api";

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

test("expanded completed history mounts a window and keeps keyboard actions available", async ({
  page,
}) => {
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
