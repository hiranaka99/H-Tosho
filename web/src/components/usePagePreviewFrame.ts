import * as React from "react";

export type DecodedPage = { src: string; w: number; h: number };
type PreloadedPage = {
  src: string;
  fallback: string | null;
  image: HTMLImageElement;
  frame: DecodedPage | null | undefined;
  result: Promise<DecodedPage | null>;
  dispose: () => void;
};

const LOADING_DELAY_MS = 100;

function preloadPage(
  src: string,
  fallback: string | null,
  priority: "high" | "low"
): PreloadedPage {
  const image = new Image();
  image.fetchPriority = priority;
  let disposed = false;
  const decode = async (url: string): Promise<DecodedPage | null> => {
    image.src = url;
    try {
      await image.decode();
      return disposed
        ? null
        : {
            src: image.src,
            w: image.naturalWidth || 1,
            h: image.naturalHeight || 1,
          };
    } catch {
      return null;
    }
  };
  const entry: PreloadedPage = {
    src,
    fallback,
    image,
    frame: undefined,
    result: decode(src).then(async (frame) => {
      if (!frame && !disposed && fallback && fallback !== src)
        frame = await decode(fallback);
      entry.frame = frame;
      return frame;
    }),
    dispose: () => {
      disposed = true;
      image.removeAttribute("src");
    },
  };
  return entry;
}

function preloadRange(page: number, pageCount: number) {
  const connection = (
    navigator as Navigator & {
      connection?: { saveData?: boolean; effectiveType?: string };
    }
  ).connection;
  if (
    connection?.saveData ||
    ["slow-2g", "2g"].includes(connection?.effectiveType ?? "")
  )
    return { first: page, last: page };
  return {
    first: Math.max(0, page - 1),
    last: Math.min(pageCount - 1, page + 2),
  };
}

function updatePreloads(
  entries: Map<number, PreloadedPage>,
  pages: readonly string[],
  fallbacks: readonly (string | null)[] | undefined,
  page: number
) {
  const { first, last } = preloadRange(page, pages.length);
  const fallbackFor = (index: number) => fallbacks?.[index] ?? null;
  for (const [index, entry] of entries) {
    if (
      index >= first &&
      index <= last &&
      entry.src === pages[index] &&
      entry.fallback === fallbackFor(index) &&
      !(index === page && entry.frame === null)
    )
      continue;
    entry.dispose();
    entries.delete(index);
  }

  const src = pages[page];
  if (!src) return undefined;

  const active =
    entries.get(page) ?? preloadPage(src, fallbackFor(page), "high");
  active.image.fetchPriority = "high";
  entries.set(page, active);
  for (let index = first; index <= last; index++) {
    const url = pages[index];
    if (url && !entries.has(index))
      entries.set(index, preloadPage(url, fallbackFor(index), "low"));
  }
  return active;
}

/** Present a decoded frame while the selected page and nearby pages load. */
export function usePagePreviewFrame(
  pages: readonly string[],
  fallbacks: readonly (string | null)[] | undefined,
  page: number
) {
  const [attempt, setAttempt] = React.useState(0);
  const src = pages[page];
  const fallback = fallbacks?.[page] ?? null;
  const selection = React.useMemo(
    () => ({ page, src, fallback, attempt }),
    [page, src, fallback, attempt]
  );
  const [settled, setSettled] = React.useState<{
    selection: typeof selection;
    frame: DecodedPage | null;
  } | null>(null);
  const [displayed, setDisplayed] = React.useState<typeof settled>(null);
  const [slow, setSlow] = React.useState<typeof selection | null>(null);
  const preloads = React.useRef(new Map<number, PreloadedPage>());

  React.useLayoutEffect(() => {
    const entries = preloads.current;
    return () => {
      for (const entry of entries.values()) entry.dispose();
      entries.clear();
    };
  }, []);

  React.useLayoutEffect(() => {
    const active = updatePreloads(
      preloads.current,
      pages,
      fallbacks,
      selection.page
    );
    if (!active) return undefined;

    // Both the decoded image and its dimensions are ready before the next paint.
    if (active.frame !== undefined) {
      setSettled({ selection, frame: active.frame });
      return undefined;
    }
    const timer = window.setTimeout(() => setSlow(selection), LOADING_DELAY_MS);
    let selected = true;
    void active.result.then((frame) => {
      if (selected) {
        window.clearTimeout(timer);
        setSettled({ selection, frame });
      }
      return undefined;
    });
    return () => {
      selected = false;
      window.clearTimeout(timer);
    };
  }, [selection, pages, fallbacks]);

  const current = settled?.selection === selection ? settled : null;
  // Navigation and a decode can be batched together. Commit only the frame
  // that matches the selection in this render.
  if (current?.frame && current !== displayed) setDisplayed(current);
  const pending = Boolean(src) && current === null;
  return {
    frame: displayed?.frame,
    displayedPage: displayed?.selection.page ?? page,
    failed: current?.frame === null,
    pending,
    showLoading: pending && slow === selection,
    retry: () => setAttempt((n) => n + 1),
  };
}
