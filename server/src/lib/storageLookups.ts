/**
 * Lookups on library storage that never block the event loop. A slow or
 * unmounted share holds up only the lookups waiting on it: at most
 * `STORAGE_LOOKUPS_AT_ONCE` are in flight across the server, so the rest of
 * the server keeps its share of the I/O threads.
 */
import fs from "node:fs";

/** Library storage lookups in flight at once, across every caller. */
const STORAGE_LOOKUPS_AT_ONCE = 16;
let inFlight = 0;
const waiting: (() => void)[] = [];

async function withLookupSlot<T>(lookUp: () => Promise<T>): Promise<T> {
  if (inFlight < STORAGE_LOOKUPS_AT_ONCE) inFlight++;
  else await new Promise<void>((resolve) => waiting.push(resolve));
  try {
    return await lookUp();
  } finally {
    // The slot passes straight to the next waiting lookup.
    const next = waiting.shift();
    if (next) next();
    else inFlight--;
  }
}

/** Whether a file or folder is there. */
export function fileOnDisk(filePath: string): Promise<boolean> {
  return withLookupSlot(() =>
    fs.promises.access(filePath).then(
      () => true,
      () => false
    )
  );
}

/** Whether a folder holds anything; an unreadable folder holds nothing. */
export function folderHoldsEntries(dir: string): Promise<boolean> {
  return withLookupSlot(() =>
    fs.promises.readdir(dir).then(
      (names) => names.length > 0,
      () => false
    )
  );
}
