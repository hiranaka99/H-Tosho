import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import type { MergeProtectionPreview } from "../../../server/src/contracts/mergeProtection";
import type { FieldPolicy } from "../../../server/src/contracts/metadata";
import { seriesDetail } from "./fixtures";

test.beforeEach(async ({ page }) => {
  await page.route("**/api/settings/downloader", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      json: {
        ...(await response.json()),
        downloadDirectory: "/library/downloads",
      },
    });
  });
  await page.route("**/api/downloads/gallery-files?**", (route) =>
    route.fulfill({ json: { files: [] } })
  );
  await page.route("**/api/downloads/library-matches", (route) =>
    route.fulfill({ json: { reports: [], warnings: [] } })
  );
  await page.route("**/api/downloads/duplicates", (route) =>
    route.fulfill({ json: { reports: [], warnings: [] } })
  );
  await page.route("**/api/kavita/status", (route) =>
    route.fulfill({ json: { configured: true, version: "0.9.1" } })
  );
  await page.route("**/api/kavita/libraries", (route) =>
    route.fulfill({ json: [{ id: 7, name: "Collection" }] })
  );
  await page.route("**/api/kavita/libraries/7/series", (route) =>
    route.fulfill({
      json: [
        {
          id: 50,
          name: "Garden Stories 01",
          artists: ["Sample Artist"],
          status: "unmatched",
        },
        {
          id: 51,
          name: "Seasonal Stories",
          artists: ["Sample Artist"],
          status: "unmatched",
        },
      ],
    })
  );
  await page.route("**/api/cbz/series/*", (route) => {
    const id = Number(route.request().url().split("/").pop());
    return route.fulfill({
      json: {
        seriesId: id,
        name: `Series ${id}`,
        dir: `/library/${id}`,
        reason: null,
        files: [`/library/${id}/Chapter 01.cbz`],
        chapterNumbers: { [`/library/${id}/Chapter 01.cbz`]: "1" },
      },
    });
  });
  await page.route("**/api/watched-searches/feed?**", (route) =>
    route.fulfill({
      json: {
        items: [
          {
            source: "hitomi",
            galleryId: "sample-02",
            title: "Garden Stories 02",
            artists: ["Sample Artist"],
            searchId: 1,
            query: "artist:sample",
            watchLabel: "Sample Artist",
            watchRemoved: false,
            foundAt: "2026-10-29T10:00:00Z",
            reviewedAt: null,
          },
        ],
        total: 1,
        inboxCount: 1,
        historyCount: 0,
        betterEditionCount: 0,
        watches: [],
      },
    })
  );
  await page.route("**/api/merge-protection/preview", (route) => {
    const body = route.request().postDataJSON();
    return route.fulfill({
      json: {
        series: [
          {
            // A merge into a new folder names no target series; 50 is the sample target.
            seriesId: body.seriesId ?? 50,
            libraryId: 7,
            name:
              body.seriesId === 51 ? "Seasonal Stories" : "Garden Stories 01",
            role: "target",
            lockedFields: [],
            revision: 0,
            titleChange: !!body.seriesName,
          },
        ],
        inheritedFields: [],
        unassociatedArchives: 0,
        canQueue: true,
        warnings: [],
      },
    });
  });
  await page.goto("/");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Home", exact: true })
  ).toBeVisible();
  await page.goto("/downloader?tab=watched");
  await page
    .getByRole("button", { name: "Select galleries", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Select Garden Stories 02", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Add to existing series", exact: true })
    .filter({ visible: true })
    .click();
  await page
    .getByRole("button", {
      name: "Select Garden Stories 01 as merge target",
      exact: true,
    })
    .click();
});

const duplicateReviewChunk = /\/assets\/DuplicateReviewDialog-[\w-]+\.js$/;

test("queueing a merge starts loading duplicate review during the check and honors the decision", async ({
  page,
}) => {
  const checkGate = Promise.withResolvers<void>();
  let checkStarted = false;
  await page.route("**/api/downloads/duplicates", async (route) => {
    checkStarted = true;
    await checkGate.promise;
    await route.fulfill({
      json: {
        reports: [
          {
            source: "hitomi",
            galleryId: "sample-02",
            title: "Garden Stories 02",
            matches: [
              {
                source: "hitomi",
                galleryId: "owned-02",
                title: "Owned copy of Garden Stories 02",
                artists: ["Sample Artist"],
                status: "completed",
                reasons: ["Matching title"],
              },
            ],
          },
        ],
        warnings: [],
      },
    });
  });
  let chunkRequests = 0;
  await page.route(duplicateReviewChunk, (route) => {
    chunkRequests++;
    return route.continue();
  });
  const submissions: unknown[] = [];
  await page.route("**/api/jobs", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    submissions.push(route.request().postDataJSON());
    return route.fulfill({ json: { id: 9003 } });
  });
  const merge = page.getByRole("dialog", { name: "Merge into series" });
  const queue = merge.getByRole("button", { name: "Queue merge (1 gallery)" });
  const review = page.getByRole("dialog", { name: "Possible duplicates" });
  await merge
    .getByRole("checkbox", {
      name: "I reviewed current protection and lock inheritance.",
    })
    .check();
  try {
    await queue.click();
    await expect.poll(() => checkStarted).toBe(true);
    await expect.poll(() => chunkRequests).toBe(1);
    await expect(review).toHaveCount(0);
  } finally {
    checkGate.resolve();
  }
  await expect(
    review.getByText("Owned copy of Garden Stories 02")
  ).toBeVisible();
  await review.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(queue).toBeEnabled();
  expect(submissions).toEqual([]);

  await queue.click();
  await review.getByRole("button", { name: "Download anyway" }).click();
  await expect(merge).toHaveCount(0);
  expect(submissions).toMatchObject([
    { downloads: [{ galleryId: "sample-02", allowDuplicate: true }] },
  ]);
  expect(chunkRequests).toBe(1);
});

test("queueing a merge with no duplicates proceeds while the review bundle is pending", async ({
  page,
}) => {
  const chunkGate = Promise.withResolvers<void>();
  let chunkStarted = false;
  await page.route(duplicateReviewChunk, async (route) => {
    chunkStarted = true;
    await chunkGate.promise;
    await route.continue();
  });
  let submission: unknown;
  await page.route("**/api/jobs", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    submission = route.request().postDataJSON();
    return route.fulfill({ json: { id: 9004 } });
  });
  const merge = page.getByRole("dialog", { name: "Merge into series" });
  await merge
    .getByRole("checkbox", {
      name: "I reviewed current protection and lock inheritance.",
    })
    .check();
  try {
    await merge
      .getByRole("button", { name: "Queue merge (1 gallery)" })
      .click();
    await expect.poll(() => chunkStarted).toBe(true);
    await expect(merge).toHaveCount(0);
    await expect(
      page.getByRole("dialog", { name: "Possible duplicates" })
    ).toHaveCount(0);
    expect(submission).toMatchObject({
      downloads: [{ galleryId: "sample-02", allowDuplicate: false }],
    });
  } finally {
    chunkGate.resolve();
  }
});

test("Watched can rename with a queued merge and preserve drafts after an error", async ({
  page,
}, testInfo) => {
  const dialog = page.getByRole("dialog", { name: "Merge into series" });
  const queue = dialog.getByRole("button", {
    name: "Queue merge (1 gallery)",
    exact: true,
  });
  await expect(queue).toBeDisabled();
  await dialog
    .getByRole("checkbox", {
      name: "I reviewed current protection and lock inheritance.",
    })
    .check();
  await expect(queue).toBeEnabled();
  await expect(
    dialog.getByLabel("New series name", { exact: true })
  ).toHaveCount(0);
  await dialog
    .getByRole("switch", { name: "Rename series", exact: true })
    .click();
  const name = dialog.getByLabel("New series name", { exact: true });
  await expect(name).toHaveValue("Garden Stories 01");
  await name.fill(" ");
  await expect(queue).toBeDisabled();
  await expect(dialog.getByRole("alert")).toHaveText(
    "Enter a series name, or turn off Rename series."
  );
  await name.fill("Garden Stories — Collected Chapters");
  await dialog
    .getByRole("textbox", {
      name: "Chapter number for Chapter 01.cbz",
      exact: true,
    })
    .fill("1.5");
  await dialog
    .getByRole("checkbox", {
      name: "I reviewed current protection and lock inheritance.",
    })
    .check();
  await expect(queue).toBeEnabled();
  await expect(
    dialog.getByText("Rename on merge:", { exact: false })
  ).toContainText("Garden Stories — Collected Chapters");
  const captures = path.resolve(".impeccable/review");
  fs.mkdirSync(captures, { recursive: true });
  for (const theme of ["light", "dark"]) {
    await page.evaluate(
      (value) =>
        document.documentElement.classList.toggle("dark", value === "dark"),
      theme
    );
    await name.scrollIntoViewIfNeeded();
    await page.screenshot({
      path: path.join(captures, `merge-${testInfo.project.name}-${theme}.png`),
      fullPage: true,
      animations: "disabled",
    });
    await dialog
      .locator("div.overflow-y-auto")
      .first()
      .evaluate((element) => {
        element.scrollTop = 0;
      });
    await page.screenshot({
      path: path.join(
        captures,
        `merge-${testInfo.project.name}-${theme}-top.png`
      ),
      fullPage: true,
      animations: "disabled",
    });
  }
  expect(
    await dialog.evaluate(
      (element) => element.scrollWidth <= element.clientWidth
    )
  ).toBe(true);
  const submissions: Record<string, unknown>[] = [];
  await page.route("**/api/jobs", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    submissions.push(route.request().postDataJSON());
    return route.fulfill(
      submissions.length === 1
        ? { status: 500, json: { error: "Try again" } }
        : { json: { id: 9001 } }
    );
  });
  await queue.click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "Could not queue the merge. Drafts kept; try again."
  );
  await expect(name).toHaveValue("Garden Stories — Collected Chapters");
  await queue.click();
  await expect(dialog).toHaveCount(0);
  expect(submissions).toHaveLength(2);
  expect(submissions[1]).toMatchObject({
    type: "merge-series",
    seriesId: 50,
    seriesName: "Garden Stories — Collected Chapters",
    existingChapters: { "/library/50/Chapter 01.cbz": "1.5" },
    downloads: [{ galleryId: "sample-02", chapter: "2" }],
  });
});

test("editing a name and switching targets abort superseded protection previews", async ({
  page,
}) => {
  const dialog = page.getByRole("dialog", { name: "Merge into series" });
  const review = dialog.getByRole("checkbox", {
    name: /I reviewed current protection/,
  });
  await expect(review).toBeVisible();
  const gate = Promise.withResolvers<void>();
  const preview = "**/api/merge-protection/preview";
  await page.route(preview, async (route) => {
    if (route.request().postDataJSON().seriesName) await gate.promise;
    await route.fallback();
  });
  const edit = async (value: string) => {
    const pending = page.waitForRequest(
      (request) =>
        request.url().endsWith("/merge-protection/preview") &&
        request.postDataJSON().seriesName === value
    );
    await dialog.getByLabel("New series name").fill(value);
    return pending;
  };
  try {
    await dialog.getByRole("switch", { name: "Rename series" }).click();
    const first = await edit("First draft");
    const second = await edit("Second draft");
    await expect.poll(() => first.failure()?.errorText).toContain("ABORTED");
    await dialog
      .getByRole("button", { name: "Select Seasonal Stories as merge target" })
      .click();
    await expect.poll(() => second.failure()?.errorText).toContain("ABORTED");
    await expect(review).toBeEnabled();
    await expect(review).not.toBeChecked();
    await expect(dialog.getByRole("alert")).toHaveCount(0);
  } finally {
    gate.resolve();
  }
});

test("changing targets resets rename drafts and leaving rename off keeps the existing name", async ({
  page,
}) => {
  const dialog = page.getByRole("dialog", { name: "Merge into series" });
  await dialog
    .getByRole("switch", { name: "Rename series", exact: true })
    .click();
  await dialog
    .getByLabel("New series name", { exact: true })
    .fill("Temporary draft");
  await dialog
    .getByRole("button", {
      name: "Select Seasonal Stories as merge target",
      exact: true,
    })
    .click();
  await expect(
    dialog.getByRole("switch", { name: "Rename series", exact: true })
  ).not.toBeChecked();
  await dialog
    .getByRole("switch", { name: "Rename series", exact: true })
    .click();
  await expect(
    dialog.getByLabel("New series name", { exact: true })
  ).toHaveValue("Seasonal Stories");
  await dialog
    .getByLabel("New series name", { exact: true })
    .fill("Ignored draft");
  await dialog
    .getByRole("switch", { name: "Rename series", exact: true })
    .click();
  let submission: Record<string, unknown> | undefined;
  await page.route("**/api/jobs", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    submission = route.request().postDataJSON();
    return route.fulfill({ json: { id: 9002 } });
  });
  await dialog
    .getByRole("checkbox", {
      name: "I reviewed current protection and lock inheritance.",
    })
    .check();
  await dialog
    .getByRole("button", { name: "Queue merge (1 gallery)", exact: true })
    .click();
  await expect(dialog).toHaveCount(0);
  expect(submission?.seriesId).toBe(51);
  expect(submission).not.toHaveProperty("seriesName");
});

function gardenStoriesPreview(
  policy: FieldPolicy,
  titleChange = true
): MergeProtectionPreview {
  return {
    series: [
      {
        ...policy,
        seriesId: 50,
        libraryId: 7,
        name: "Garden Stories 01",
        role: "target",
        titleChange,
      },
    ],
    inheritedFields: policy.lockedFields,
    unassociatedArchives: 0,
    canQueue: !titleChange || !policy.lockedFields.includes("title"),
    warnings: [],
  };
}

test("unlocking a title saves the reviewed policy without reading it again", async ({
  page,
}) => {
  let policy: FieldPolicy = {
    lockedFields: ["title", "summary", "cover"],
    revision: 4,
  };
  const policyRequests: string[] = [];
  const policyWrites: unknown[] = [];
  let renamePreviews = 0;
  await page.route("**/api/series/50/field-locks", (route) => {
    const method = route.request().method();
    policyRequests.push(method);
    if (method === "PUT") {
      const body = route.request().postDataJSON();
      policyWrites.push(body);
      if (body.expectedRevision !== policy.revision)
        return route.fulfill({
          status: 409,
          json: { error: "Protection settings changed" },
        });
      policy = {
        lockedFields: body.lockedFields,
        revision: policy.revision + 1,
      };
    }
    return route.fulfill({ json: policy });
  });
  await page.route("**/api/merge-protection/preview", (route) => {
    const body = route.request().postDataJSON();
    if (body.seriesName === "Protected rename") renamePreviews++;
    const changing = body.seriesName && body.seriesName !== "Garden Stories 01";
    return route.fulfill({ json: gardenStoriesPreview(policy, !!changing) });
  });
  const dialog = page.getByRole("dialog", { name: "Merge into series" });
  await dialog
    .getByRole("switch", { name: "Rename series", exact: true })
    .click();
  await dialog
    .getByLabel("New series name", { exact: true })
    .fill("Protected rename");
  const queue = dialog.getByRole("button", {
    name: "Queue merge (1 gallery)",
    exact: true,
  });
  await expect(queue).toBeDisabled();
  await expect(
    dialog.getByRole("checkbox", {
      name: "I reviewed current protection and lock inheritance.",
    })
  ).toBeDisabled();
  await dialog
    .getByRole("button", {
      name: "Unlock title for Garden Stories 01",
      exact: true,
    })
    .click();
  await expect(
    dialog.getByRole("checkbox", {
      name: "I reviewed current protection and lock inheritance.",
    })
  ).toBeEnabled();
  await expect(queue).toBeDisabled();
  await expect(dialog.getByText("· target · revision 5")).toBeVisible();
  await expect(dialog.getByText(/^Protected fields:/)).toContainText(
    "Protected fields: summary, cover."
  );
  expect(policyRequests).toEqual(["PUT"]);
  expect(renamePreviews).toBe(2);
  expect(policyWrites).toEqual([
    { lockedFields: ["summary", "cover"], expectedRevision: 4 },
  ]);
  await dialog
    .getByRole("checkbox", {
      name: "I reviewed current protection and lock inheritance.",
    })
    .check();
  await expect(queue).toBeEnabled();
  await dialog
    .getByLabel("New series name", { exact: true })
    .fill("Another draft");
  await expect(queue).toBeDisabled();
  await expect(
    dialog.getByRole("checkbox", {
      name: "I reviewed current protection and lock inheritance.",
    })
  ).not.toBeChecked();

  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  const archive = "/library/50/Chapter 01.cbz";
  await page.route("**/api/cbz/comicinfo?**", (route) =>
    route.fulfill({
      json: {
        path: archive,
        hasEntry: false,
        fields: {},
        order: [],
        raw: null,
      },
    })
  );
  const navigation = page.getByRole("button", { name: "Open navigation" });
  if (await navigation.isVisible()) await navigation.click();
  await page.getByRole("link", { name: "Libraries", exact: true }).click();
  await page
    .getByRole("button", { name: "Actions for Garden Stories 01" })
    .click();
  await page.getByRole("menuitem", { name: "Edit ComicInfo.xml" }).click();
  const editor = page.getByRole("dialog", { name: "Edit ComicInfo" });
  const openArchive = editor.getByRole("button", { name: `Open ${archive}` });
  const savedFields = editor
    .getByRole("region", { name: "ComicInfo protection scope" })
    .getByText(
      "Protected from H-Tosho sync and automated merge changes: summary, cover."
    );
  await expect(openArchive.or(savedFields).first()).toBeVisible();
  if (await openArchive.isVisible()) await openArchive.click();
  await expect(savedFields).toBeVisible();
  expect(policyRequests).toEqual(["PUT"]);
});

for (const { status, error } of [
  { status: 409, error: "Protection settings changed; reload and try again" },
  { status: 500, error: "Could not save field protection" },
]) {
  test(`an unlock failure (${status}) leaves the merge unapproved`, async ({
    page,
  }) => {
    const policyRequests: string[] = [];
    const policyWrites: unknown[] = [];
    const reviewedPolicy: FieldPolicy = {
      lockedFields: ["title", "cover"],
      revision: 4,
    };
    await page.route("**/api/series/50/field-locks", (route) => {
      const method = route.request().method();
      policyRequests.push(method);
      if (method === "POST")
        return route.fulfill({
          json: { ...reviewedPolicy, revision: status === 409 ? 5 : 4 },
        });
      policyWrites.push(route.request().postDataJSON());
      return route.fulfill({ status, json: { error } });
    });
    await page.route("**/api/merge-protection/preview", (route) => {
      if (route.request().postDataJSON().seriesName !== "Blocked rename")
        return route.fallback();
      return route.fulfill({ json: gardenStoriesPreview(reviewedPolicy) });
    });
    const dialog = page.getByRole("dialog", { name: "Merge into series" });
    await dialog.getByRole("switch", { name: "Rename series" }).click();
    await dialog.getByLabel("New series name").fill("Blocked rename");
    await dialog
      .getByRole("button", { name: "Unlock title for Garden Stories 01" })
      .click();

    await expect(dialog.getByRole("alert")).toHaveText(error);
    await expect(dialog.getByText("· target · revision 4")).toBeVisible();
    const review = dialog.getByRole("checkbox", {
      name: "I reviewed current protection and lock inheritance.",
    });
    await expect(review).not.toBeChecked();
    await expect(review).toBeDisabled();
    await expect(
      dialog.getByRole("button", {
        name: "Queue merge (1 gallery)",
        exact: true,
      })
    ).toBeDisabled();
    expect(policyRequests).toEqual(["PUT"]);
    expect(policyWrites).toEqual([
      { lockedFields: ["cover"], expectedRevision: 4 },
    ]);
  });
}

test("changed queue-time protection appears from the recheck and needs fresh approval", async ({
  page,
}) => {
  let previews = 0;
  await page.route("**/api/merge-protection/preview", (route) => {
    if (route.request().postDataJSON().seriesName !== "Queue-time review")
      return route.fallback();
    previews++;
    const changed = previews > 1;
    return route.fulfill({
      json: gardenStoriesPreview({
        lockedFields: changed ? ["summary", "cover"] : ["cover"],
        revision: changed ? 12 : 11,
      }),
    });
  });
  let queues = 0;
  await page.route("**/api/jobs", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    queues++;
    return route.fulfill({ json: { id: 9003 } });
  });
  const dialog = page.getByRole("dialog", { name: "Merge into series" });
  const queue = dialog.getByRole("button", {
    name: "Queue merge (1 gallery)",
    exact: true,
  });
  const review = dialog.getByRole("checkbox", {
    name: "I reviewed current protection and lock inheritance.",
  });
  await dialog.getByRole("switch", { name: "Rename series" }).click();
  await dialog.getByLabel("New series name").fill("Queue-time review");
  await expect(dialog.getByText("· target · revision 11")).toBeVisible();
  await review.check();
  await queue.click();

  await expect(
    dialog.getByText(
      "Merge protection changed. Review the refreshed protection before queueing.",
      { exact: true }
    )
  ).toBeVisible();
  await expect(dialog.getByText("· target · revision 12")).toBeVisible();
  await expect(dialog.getByText(/^Protected fields:/)).toContainText(
    "Protected fields: summary, cover."
  );
  await expect(review).not.toBeChecked();
  await expect(queue).toBeDisabled();
  expect(previews).toBe(2);
  expect(queues).toBe(0);

  await review.check();
  await queue.click();
  await expect(dialog).toHaveCount(0);
  expect(previews).toBe(3);
  expect(queues).toBe(1);
});

test("single-archive ComicInfo opens directly and loads Field Policy while the listing is pending", async ({
  page,
}, testInfo) => {
  const xml =
    "<ComicInfo><Series>Protected title</Series><Summary>Protected summary</Summary></ComicInfo>";
  await page.route("**/api/kavita/status", (route) =>
    route.fulfill({ json: { configured: true, version: "0.9.1" } })
  );
  await page.route("**/api/series/50", (route) =>
    route.fulfill({
      json: seriesDetail({
        series: { id: 50, libraryId: 7, name: "Garden Stories 01" },
      }),
    })
  );
  const file = "/library/50/Chapter 01.cbz";
  let releaseListing!: () => void;
  const listingPending = new Promise<void>((resolve) => {
    releaseListing = resolve;
  });
  let listingRequested = false;
  await page.route("**/api/cbz/series/50", async (route) => {
    listingRequested = true;
    await listingPending;
    await route.fulfill({
      json: {
        seriesId: 50,
        name: "Garden Stories 01",
        dir: "/library/50",
        reason: null,
        files: [file],
        chapterNumbers: { [file]: "1" },
      },
    });
  });
  await page.route("**/api/cbz/comicinfo?**", (route) =>
    route.fulfill({
      json: {
        path: file,
        hasEntry: true,
        fields: { Series: "Protected title", Summary: "Protected summary" },
        order: ["Series", "Summary"],
        raw: xml,
      },
    })
  );
  let unlocks = 0;
  let policyRequested = false;
  await page.route("**/api/series/50/field-locks", (route) => {
    if (route.request().method() === "PUT") unlocks++;
    else policyRequested = true;
    return route.fulfill({
      json: { lockedFields: ["title", "summary"], revision: 2 },
    });
  });
  const submissions: Record<string, unknown>[] = [];
  await page.route("**/api/jobs", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    submissions.push(route.request().postDataJSON());
    return route.fulfill({ json: { id: 9900 } });
  });
  await page.goto("/libraries/7?series=50&action=comicinfo");
  const editor = page.getByRole("dialog", {
    name: "Edit ComicInfo",
    exact: true,
  });
  try {
    await expect.poll(() => listingRequested && policyRequested).toBe(true);
  } finally {
    releaseListing();
  }
  await expect(editor.getByLabel("Series", { exact: true })).toHaveValue(
    "Protected title"
  );
  await expect(editor.getByLabel("CBZ file path")).toBeHidden();
  await expect(
    editor.getByRole("region", { name: "ComicInfo protection scope" })
  ).toContainText("title, summary");
  await expect(
    editor.getByText(
      "Deliberate manual ComicInfo editing is allowed and does not clear protection.",
      { exact: false }
    )
  ).toBeVisible();
  await editor.getByLabel("Series", { exact: true }).fill("Deliberate edit");
  await page.screenshot({
    path: `.impeccable/review/comicinfo-protection-${testInfo.project.name}-light.png`,
    animations: "disabled",
  });
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await page.screenshot({
    path: `.impeccable/review/comicinfo-protection-${testInfo.project.name}-dark.png`,
    animations: "disabled",
  });
  await page.evaluate(() => document.documentElement.classList.remove("dark"));
  await editor.getByRole("button", { name: "Queue save", exact: true }).click();
  await expect.poll(() => submissions.length).toBe(1);
  expect(submissions[0]).toMatchObject({
    type: "edit-comicinfo",
    seriesId: 50,
    fields: { Series: "Deliberate edit" },
  });
  expect(unlocks).toBe(0);
  await page.goto("/libraries?file=%2Flibrary%2F50%2FChapter%2001.cbz");
  const pathEditor = page.getByRole("dialog", {
    name: "Edit ComicInfo",
    exact: true,
  });
  await expect(
    pathEditor.getByRole("region", { name: "ComicInfo protection scope" })
  ).toContainText("Series protection is unavailable for this path");
  await pathEditor.getByLabel("Series", { exact: true }).fill("Path-only edit");
  await pathEditor
    .getByRole("button", { name: "Queue save", exact: true })
    .click();
  await expect.poll(() => submissions.length).toBe(2);
  expect(submissions[1]).not.toHaveProperty("seriesId");
  expect(unlocks).toBe(0);
});
