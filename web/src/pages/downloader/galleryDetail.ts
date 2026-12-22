import * as React from "react";
import {
  queryOptions,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { doujinGallery, type DoujinSearchResult } from "../../lib/api/doujin";
import { QUERY_STALE_TIME, queryKeys } from "../../lib/queryKeys";

type GalleryRef = Pick<DoujinSearchResult, "source" | "galleryId">;

/** A gallery's details as Gallery Detail loads them; prefetches share this entry. */
export function galleryDetailQuery({ source, galleryId }: GalleryRef) {
  return queryOptions({
    queryKey: queryKeys.doujinGallery(source, galleryId),
    queryFn: ({ signal }) => doujinGallery(source, galleryId, signal),
    staleTime: QUERY_STALE_TIME.DOUJIN_PROVIDER,
  });
}

/**
 * A press that may open Gallery Detail. Only a primary mouse button counts:
 * a touch or pen press may be the start of a scroll, so it waits for the click.
 */
export function isDetailIntentPress(event: React.PointerEvent): boolean {
  return event.pointerType === "mouse" && event.button === 0;
}

/**
 * Gallery Detail intent, shared by everything that opens it.
 * - `prefetch`: on a press, start the detail request the modal then reuses.
 *   A press that never becomes a click costs only that one request.
 * - `warm`: on open, also start loading the first preview page as soon as the
 *   details arrive, while the modal itself may still be loading.
 */
export function useGalleryDetailPrefetch() {
  const qc = useQueryClient();
  return React.useMemo(
    () => ({
      prefetch: (item: GalleryRef) =>
        void qc.prefetchQuery(galleryDetailQuery(item)),
      warm: (item: GalleryRef) => void warmFirstPreview(qc, item),
    }),
    [qc]
  );
}

async function warmFirstPreview(qc: QueryClient, item: GalleryRef) {
  let first: string | undefined;
  try {
    first = (await qc.fetchQuery(galleryDetailQuery(item))).previewPages[0];
  } catch {
    // The modal shows the failure and offers Retry; nothing to warm.
    return;
  }
  if (!first) return;
  const image = new Image();
  image.fetchPriority = "high";
  image.decoding = "async";
  image.src = first;
}
