import type {
  DoujinGallery,
  DoujinProvider,
  DoujinSearchPage,
  DoujinSearchResult,
  DoujinSuggestion,
} from "../../contracts/replies.js";
import {
  recordGalleryIdentity,
  resolveDuplicateGallery,
} from "../../services/galleryDuplicates.js";
import { Hono } from "hono";
import {
  getDoujinProvider,
  listDoujinProviders,
} from "../../downloader/providers.js";
import { getEhentaiAccountSite } from "../../services/ehentaiAccount.js";
import { currentPrincipal } from "../../services/auth.js";
import { unifiedSuggestions } from "../../services/unifiedSuggestions.js";
import {
  runUnifiedSearch,
  UnifiedQueryError,
  UnifiedSessionError,
} from "../../services/unifiedSearch.js";
import { rewriteDoujinPages } from "../media.js";
import {
  publicCover,
  publicUnifiedCovers,
} from "../../downloader/publicCovers.js";
import {
  isUnifiedSort,
  offeredSort,
} from "../../contracts/doujinProviders/index.js";
import {
  isDoujinSource,
  type UnifiedSearchStreamEvent,
} from "../../contracts/doujin.js";

import { errMsg } from "../../lib/errors.js";
import { readJsonObject } from "../../lib/requestBody.js";
import { isStringArray } from "../../contracts/guards.js";
export const api = new Hono();
api.get("/doujin/providers", (c) => {
  // The E-Hentai entry reflects the saved account's family site (E-Hentai vs
  // ExHentai) so the UI labels and origin follow the user's configuration.
  try {
    return c.json<DoujinProvider[]>(
      listDoujinProviders(getEhentaiAccountSite())
    );
  } catch {
    return c.json<DoujinProvider[]>(listDoujinProviders());
  }
});

/** Search a doujinshi source by keyword/tag/artist/id-or-url. */
api.post("/doujin/search", async (c) => {
  const body = await c.req.json<{
    source: string;
    query: string;
    sort?: unknown;
    offset?: number;
    limit?: number;
    deferDetails?: boolean;
  } | null>();
  if (
    !body ||
    typeof body.source !== "string" ||
    !body.source ||
    typeof body.query !== "string" ||
    !body.query.trim()
  )
    return c.json({ error: "source and query are required" }, 400);
  const provider = getDoujinProvider(body.source);
  if (!provider)
    return c.json({ error: `Unknown source: ${body.source}` }, 400);
  // Each Doujin Provider offers the sorts its descriptor lists. Anything
  // else (a stale saved search, an unknown value) uses the default ordering.
  const sort = offeredSort(provider.id, body.sort);
  const paged = body.offset !== undefined || body.limit !== undefined;
  if (
    paged &&
    (!Number.isSafeInteger(body.offset ?? 0) ||
      (body.offset ?? 0) < 0 ||
      !Number.isSafeInteger(body.limit ?? 25) ||
      (body.limit ?? 25) < 1 ||
      (body.limit ?? 25) > 100)
  ) {
    return c.json(
      {
        error: "offset must be nonnegative and limit must be between 1 and 100",
      },
      400
    );
  }
  try {
    // Every Doujin Provider pages its own results; a paged request never
    // falls back to slicing one capped search.
    // A pager only needs to know whether another page exists, so a paged
    // request never asks for an exact total: an nHentai artist search reads
    // just the listing pages that cover the window instead of the whole
    // catalogue.
    if (paged) {
      if (!provider.searchPage)
        return c.json(
          { error: `${provider.name} search does not support paging` },
          400
        );
      const page = await provider.searchPage(
        body.query,
        body.offset ?? 0,
        body.limit ?? 25,
        sort,
        { exactTotal: false, deferMetadata: body.deferDetails === true }
      );
      return c.json<DoujinSearchPage>({
        ...page,
        items: page.items.map(publicCover),
      });
    }
    // An unpaged request returns one capped list (Doujin Providers cap
    // internally).
    const results = await provider.search(body.query, 1000, sort);
    return c.json<DoujinSearchResult[]>(results.map(publicCover));
  } catch (e) {
    return c.json({ error: errMsg(e) }, 502);
  }
});

/**
 * The artists and tags of results a paged search with `deferDetails: true`
 * returned as `detailsPending`. Body: { source, galleryIds }. Galleries the
 * server no longer remembers are left out.
 */
api.post("/doujin/search/details", async (c) => {
  const body = await readJsonObject(c);
  const galleryIds = body?.galleryIds;
  if (
    !isDoujinSource(body?.source) ||
    !isStringArray(galleryIds) ||
    galleryIds.length > 100
  )
    return c.json(
      { error: "source and up to 100 galleryIds are required" },
      400
    );
  try {
    const provider = getDoujinProvider(body.source);
    const items =
      (await provider?.searchDetails?.(galleryIds, c.req.raw.signal)) ?? [];
    return c.json<DoujinSearchResult[]>(items.map(publicCover));
  } catch (e) {
    return c.json({ error: errMsg(e) }, 502);
  }
});

/** Status and body for a unified-search failure. */
function unifiedError(e: unknown): {
  status: 400 | 409 | 410 | 502;
  body: { error: string; kind?: string };
} {
  if (e instanceof UnifiedQueryError)
    return { status: 400, body: { error: e.message } };
  if (e instanceof UnifiedSessionError) {
    return {
      status: e.kind === "expired" || e.kind === "stale" ? 410 : 409,
      body: { error: e.message, kind: e.kind },
    };
  }
  return { status: 502, body: { error: errMsg(e) } };
}

/** Unified search across all doujinshi sources with bounded per-source lanes.
 *  Body: { query, sort? } to start, or { cursor, retry?, sort? } to continue a
 *  session. `sort` is one of UNIFIED_SORTS (default Newest); a continuation
 *  that names a different sort than its session's is stale.
 *  Responses are cached per cursor server-side; repeat the last cursor to
 *  replay its page. Pages are cached with raw covers; they are made public
 *  here, on the way out.
 *
 *  `stream: true` answers with NDJSON UnifiedSearchStreamEvent lines, so each
 *  provider's results show as soon as it answers and artists and tags can
 *  follow their cards. The status line waits for the first event: errors
 *  raised before any progress (bad query, URL lookups, a stale cursor) keep
 *  their plain JSON error response, and a page with nothing before or after
 *  it is answered as plain JSON. */
api.post("/doujin/search/unified", async (c) => {
  const body = await readJsonObject(c);
  if (!body) return c.json({ error: "Invalid request body" }, 400);
  const { query, cursor, limit, sort } = body;
  if (
    (query !== undefined && typeof query !== "string") ||
    (cursor !== undefined && typeof cursor !== "string")
  )
    return c.json({ error: "query and cursor must be text" }, 400);
  if (
    limit !== undefined &&
    (typeof limit !== "number" ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 50)
  ) {
    return c.json({ error: "limit must be between 1 and 50" }, 400);
  }
  if (sort !== undefined && !isUnifiedSort(sort))
    return c.json({ error: "sort is not an All sources sort" }, 400);
  if (cursor && query)
    return c.json(
      { error: "Send either a new query or a continuation cursor, not both" },
      400
    );
  if (!cursor && !query?.trim())
    return c.json({ error: "query is required" }, 400);
  const controller = new AbortController();
  c.req.raw.signal.addEventListener("abort", () => controller.abort(), {
    once: true,
  });
  const req = {
    query,
    cursor,
    retry: typeof body.retry === "string" ? body.retry : undefined,
    limit,
    sort,
    principal: currentPrincipal(c),
  };

  if (body.stream === true) {
    const encoder = new TextEncoder();
    const pending: Uint8Array[] = [];
    let sink: ReadableStreamDefaultController<Uint8Array> | null = null;
    let closed = false;
    const write = (event: UnifiedSearchStreamEvent) => {
      if (closed) return;
      const chunk = encoder.encode(`${JSON.stringify(event)}\n`);
      if (sink) sink.enqueue(chunk);
      else pending.push(chunk);
    };
    let progressed!: () => void;
    const firstProgress = new Promise<"progress">((resolve) => {
      progressed = () => resolve("progress");
    });
    const lateDetails: Promise<void>[] = [];
    const work = runUnifiedSearch(
      req,
      controller.signal,
      (progress) => {
        write({ type: "progress", ...publicUnifiedCovers(progress) });
        progressed();
      },
      {
        onDetails: (details) =>
          write({
            type: "details",
            ...publicUnifiedCovers({ ...details, items: [] }),
          }),
        track: (details) => lateDetails.push(details),
      }
    );
    const first = await Promise.race([
      firstProgress,
      work.then(
        () => "settled" as const,
        () => "settled" as const
      ),
    ]);
    if (first === "settled" && !pending.length && !lateDetails.length) {
      try {
        return c.json(publicUnifiedCovers(await work), 200, {
          "Cache-Control": "private, no-store",
        });
      } catch (e) {
        const { status, body: errorBody } = unifiedError(e);
        return c.json(errorBody, status);
      }
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controllerRef) {
        sink = controllerRef;
        for (const chunk of pending.splice(0)) controllerRef.enqueue(chunk);
        void work
          .then(
            async (page) => {
              write({ type: "page", page: publicUnifiedCovers(page) });
              await Promise.all(lateDetails);
              return undefined;
            },
            (e: unknown) => {
              const { status, body: errorBody } = unifiedError(e);
              write({
                type: "error",
                error: errorBody.error,
                status,
                ...(errorBody.kind ? { kind: errorBody.kind } : {}),
              });
            }
          )
          .finally(() => {
            closed = true;
            try {
              controllerRef.close();
            } catch {
              /* reader already gone */
            }
          });
      },
      cancel() {
        closed = true;
        controller.abort();
      },
    });
    // no-transform keeps compression and proxies from buffering the events.
    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "private, no-store, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  }

  try {
    const page = await runUnifiedSearch(req, controller.signal);
    return c.json(publicUnifiedCovers(page), 200, {
      "Cache-Control": "private, no-store",
    });
  } catch (e) {
    const { status, body: errorBody } = unifiedError(e);
    return c.json(errorBody, status);
  }
});

/** Autocomplete tag/artist suggestions for a doujinshi source search box. */
api.post("/doujin/suggestions", async (c) => {
  const body = await c.req.json<{
    source: string;
    query: string;
    context?: string;
  } | null>();
  if (
    !body ||
    typeof body.source !== "string" ||
    !body.source ||
    typeof body.query !== "string" ||
    !body.query.trim()
  )
    return c.json({ error: "source and query are required" }, 400);
  if (body.source === "unified")
    return c.json<DoujinSuggestion[]>(
      await unifiedSuggestions(body.query, 10, c.req.raw.signal)
    );
  const provider = getDoujinProvider(body.source);
  if (!provider)
    return c.json({ error: `Unknown source: ${body.source}` }, 400);
  if (typeof provider.suggest !== "function") return c.json([]);
  try {
    return c.json<DoujinSuggestion[]>(
      await provider.suggest(
        body.query,
        10,
        typeof body.context === "string" ? body.context : undefined,
        c.req.raw.signal
      )
    );
  } catch (e) {
    return c.json({ error: errMsg(e) }, 502);
  }
});

/** Resolve full gallery metadata + image list (for preview / page count). */
api.post("/doujin/gallery", async (c) => {
  const body = await readJsonObject(c);
  const source = body?.source;
  const idOrUrl = body?.idOrUrl;
  if (
    typeof source !== "string" ||
    !source ||
    typeof idOrUrl !== "string" ||
    !idOrUrl.trim()
  )
    return c.json({ error: "source and idOrUrl are required" }, 400);
  if (!isDoujinSource(source))
    return c.json({ error: `Unknown source: ${source}` }, 400);
  try {
    // Page URLs stay behind the authenticated, allowlisted media proxy so the
    // browser never needs provider-specific Referer headers or direct CDN access.
    const gallery = await resolveDuplicateGallery(source, idOrUrl);
    recordGalleryIdentity(gallery);
    const {
      pages,
      pageFallbacks,
      requestHeaders: _requestHeaders,
      resolvePageUrl: _resolvePageUrl,
      ...meta
    } = gallery;
    return c.json<DoujinGallery>({
      ...publicCover(meta),
      tagNamespaces: meta.tagNamespaces?.map((namespace) => namespace ?? null),
      ...rewriteDoujinPages(pages, pageFallbacks),
      pageCount: pages.length,
    });
  } catch (e) {
    return c.json({ error: errMsg(e) }, 502);
  }
});

/** Resolve authoritative metadata and compare against ownership, active work, and local CBZ files. */
