import type { Page } from "@playwright/test";

export interface SentDownload {
  source: string;
  galleryId: string;
  url?: string;
  allowDuplicate?: boolean;
}

/**
 * Accept downloads without an output folder, refusing like the server does:
 * an enqueue that has not approved its duplicates gets the server's own
 * duplicate check back as a `409`. Returns every enqueue the page sent.
 */
export async function acceptEnqueuesAfterReview(
  page: Page,
  id: number
): Promise<SentDownload[]> {
  const sent: SentDownload[] = [];
  await page.route("**/api/downloads", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = route.request().postDataJSON() as SentDownload;
    sent.push(body);
    if (body.allowDuplicate !== true) {
      const { source, galleryId, url } = body;
      const check = await page.request.post("/api/downloads/duplicates", {
        data: { items: [{ source, galleryId, ...(url ? { url } : {}) }] },
      });
      const duplicates = (await check.json()) as {
        reports: { matches: unknown[] }[];
      };
      if (duplicates.reports.some((report) => report.matches.length))
        return route.fulfill({
          status: 409,
          json: { error: "possible-duplicate", ...duplicates },
        });
    }
    return route.fulfill({ status: 201, json: { id, status: "queued" } });
  });
  return sent;
}
