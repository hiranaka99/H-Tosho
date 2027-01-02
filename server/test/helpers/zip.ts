import fs from "node:fs";
import { crc32, deflateRawSync } from "node:zlib";
import { readZipDirectoryFromDisk } from "../../src/lib/cbz.js";
import {
  dosDateTime,
  encodeHeaders,
  endOfCentralDirectory,
} from "../../src/lib/zipRecords.js";

const MAX_ZIP32_OFFSET = 0xffffffff;

interface ZipEntry {
  name: string;
  data: Buffer;
}

/** Build an in-memory ZIP archive synchronously for test fixtures. */
export function buildZip(entries: ZipEntry[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  const now = dosDateTime(new Date());

  for (const entry of entries) {
    let method = 0;
    let payload = entry.data;
    const compressed = deflateRawSync(entry.data);
    if (compressed.length < entry.data.length) {
      method = 8;
      payload = compressed;
    }
    if (
      offset > MAX_ZIP32_OFFSET ||
      payload.length > MAX_ZIP32_OFFSET ||
      entry.data.length > MAX_ZIP32_OFFSET
    ) {
      throw new Error("Archive exceeds the 4 GiB ZIP32 limit.");
    }
    const headers = encodeHeaders({
      name: entry.name,
      method,
      crc: crc32(entry.data),
      compressedSize: payload.length,
      uncompressedSize: entry.data.length,
      offset,
      ...now,
    });
    parts.push(headers.local, payload);
    central.push(headers.central);
    offset += headers.local.length + payload.length;
  }

  const centralStart = offset;
  let centralSize = 0;
  for (const b of central) centralSize += b.length;

  return Buffer.concat([
    ...parts,
    ...central,
    endOfCentralDirectory(entries.length, centralStart, centralSize),
  ]);
}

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
