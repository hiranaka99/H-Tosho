/**
 * Lookups on library storage that never block the event loop. A slow or
 * unmounted share holds up only the lookups waiting on it: at most
 * `STORAGE_LOOKUPS_AT_ONCE` are in flight across the server, so the rest of
 * the server keeps its share of the I/O threads.
 */
import fs from "node:fs";
import { createSlots } from "./slots.js";

/** Library storage lookups in flight at once, across every caller. */
const STORAGE_LOOKUPS_AT_ONCE = 16;
const withLookupSlot = createSlots(STORAGE_LOOKUPS_AT_ONCE);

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
