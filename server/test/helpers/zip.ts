import fs from "node:fs";
import { readZipDirectoryFromDisk } from "../../src/lib/cbz.js";

/** Every entry of a ZIP file in archive order, with its raw central record. */
export async function zipEntries(file: string) {
  const handle = await fs.promises.open(file);
  try {
    const { size } = await handle.stat();
    return (await readZipDirectoryFromDisk(handle, size)).entries;
  } finally {
    await handle.close();
  }
}
