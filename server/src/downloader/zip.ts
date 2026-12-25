import { crc32, deflateRaw, deflateRawSync } from "node:zlib";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { BufferedWriter } from "../lib/bufferedWriter.js";
import {
  dosDateTime,
  encodeHeaders,
  endOfCentralDirectory,
} from "../lib/zipRecords.js";

const deflateRawAsync = promisify(deflateRaw);
// 0xffff in the EOCD entry count is the ZIP64 marker; readers (including
// lib/cbz.ts) treat it as ZIP64, so a plain ZIP32 archive holds at most 0xfffe.
const MAX_ZIP32_ENTRIES = 0xfffe;
const MAX_ZIP32_OFFSET = 0xffffffff;
const ZIP_WRITE_BUFFER_SIZE = 4 * 1024 * 1024;

/**
 * Minimal, dependency-free ZIP (CBZ) writer.
 *
 * Uses DEFLATE compression (method 8) where it actually saves space — XML and
 * other text — while already-compressed image payloads are stored (method 0),
 * so galleries stay small on disk while remaining fully readable by Kavita and
 * any other CBZ consumer. All entries are written in "local file header +
 * central directory" order per the PKZIP spec. Offsets are computed as we
 * append, then the central directory and End-Of-Central-Directory record are
 * finalized at the end.
 *
 * Two entry points: `buildZip` (in-memory, for small payloads) and
 * `buildZipFromFiles`, which uses bounded page read-ahead and buffered writes.
 */

interface Entry {
  name: string; // UTF-8 entry path (no leading slash)
  data: Buffer;
}

/** One encoded entry: local header (incl. name), payload, central record (incl. name). */
interface EncodedEntry {
  local: Buffer;
  payload: Buffer;
  central: Buffer;
}

function encodeEntryWithPayload(
  name: string,
  data: Buffer,
  payload: Buffer,
  method: number,
  offset: number,
  now: { time: number; date: number }
): EncodedEntry {
  if (
    offset > MAX_ZIP32_OFFSET ||
    payload.length > MAX_ZIP32_OFFSET ||
    data.length > MAX_ZIP32_OFFSET
  ) {
    throw new Error(
      "Archive exceeds the 4 GiB CBZ limit; use Image folder format for galleries this large."
    );
  }

  const headers = encodeHeaders({
    name,
    method,
    crc: crc32(data),
    compressedSize: payload.length,
    uncompressedSize: data.length,
    offset,
    ...now,
  });
  return { ...headers, payload };
}

function encodeEntry(
  name: string,
  data: Buffer,
  offset: number,
  now: { time: number; date: number },
  tryDeflate: boolean
): EncodedEntry {
  // Prefer deflate only when it actually saves space; otherwise store.
  // Already-compressed payloads skip the deflate attempt entirely: it costs
  // full-zlib CPU synchronously on the event loop and saves <2% on JPEG/WebP.
  let method = 0;
  let payload = data;
  if (tryDeflate) {
    const compressed = deflateRawSync(data);
    if (compressed.length < data.length) {
      method = 8;
      payload = compressed;
    }
  }
  return encodeEntryWithPayload(name, data, payload, method, offset, now);
}

export async function encodeEntryAsync(
  name: string,
  data: Buffer,
  offset: number,
  now: { time: number; date: number },
  tryDeflate: boolean
): Promise<EncodedEntry> {
  let method = 0;
  let payload = data;
  if (tryDeflate) {
    const compressed = await deflateRawAsync(data);
    if (compressed.length < data.length) {
      method = 8;
      payload = compressed;
    }
  }
  return encodeEntryWithPayload(name, data, payload, method, offset, now);
}

/** File extensions whose payload is already compressed — stored, never deflated. */
const STORE_EXTENSIONS: Record<string, true> = {
  jpg: true,
  jpeg: true,
  png: true,
  webp: true,
  avif: true,
  gif: true,
  jxl: true,
  heic: true,
  heif: true,
};

/** Build a ZIP archive (Buffer) from the given named entries. */
export function buildZip(entries: Entry[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  const now = dosDateTime(new Date());

  for (const entry of entries) {
    const spec = encodeEntry(entry.name, entry.data, offset, now, true);
    parts.push(spec.local, spec.payload);
    central.push(spec.central);
    offset += spec.local.length + spec.payload.length;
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

/**
 * Build a ZIP archive at `destPath` from page files on disk. Read ahead while
 * coalescing page entries into positional writes. Only a complete archive
 * replaces the destination.
 */
export async function buildZipFromFiles(
  files: { name: string; path: string }[],
  destPath: string,
  inlineEntries: Entry[] = [],
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();
  const totalEntries = files.length + inlineEntries.length;
  if (totalEntries > MAX_ZIP32_ENTRIES) {
    throw new Error(
      "Archive exceeds the 65,534-entry CBZ limit; use Image folder format for galleries this large."
    );
  }
  const stagingDir = await fs.promises.mkdtemp(
    path.join(path.dirname(destPath), ".htosho-zip-")
  );
  const stagingPath = path.join(stagingDir, "archive.cbz");
  try {
    const out = await fs.promises.open(stagingPath, "wx");
    const READ_AHEAD = 4;
    const pendingReads = new Map<number, Promise<Buffer>>();
    try {
      const writer = new BufferedWriter(out, destPath, ZIP_WRITE_BUFFER_SIZE);
      const central: Buffer[] = [];
      const now = dosDateTime(new Date());
      const append = async (
        name: string,
        data: Buffer,
        tryDeflate: boolean
      ): Promise<void> => {
        signal?.throwIfAborted();
        const spec = await encodeEntryAsync(
          name,
          data,
          writer.offset,
          now,
          tryDeflate
        );
        await writer.write(spec.local);
        await writer.write(spec.payload);
        central.push(spec.central);
      };
      /** Start reading one page, or join the read already under way. */
      const readPage = (index: number): Promise<Buffer> => {
        let read = pendingReads.get(index);
        if (!read) {
          read = fs.promises.readFile(files[index].path);
          read.catch(() => {}); // observed when awaited or settled below; never an unhandled rejection after an abort
          pendingReads.set(index, read);
        }
        return read;
      };

      for (let i = 0; i < Math.min(READ_AHEAD, files.length); i++)
        void readPage(i);
      for (let index = 0; index < files.length; index++) {
        signal?.throwIfAborted();
        const f = files[index];
        const data = await readPage(index);
        pendingReads.delete(index);
        if (index + READ_AHEAD < files.length && !signal?.aborted)
          void readPage(index + READ_AHEAD);
        const ext = f.name.slice(f.name.lastIndexOf(".") + 1).toLowerCase();
        await append(f.name, data, !STORE_EXTENSIONS[ext]);
      }
      for (const e of inlineEntries) await append(e.name, e.data, true);

      signal?.throwIfAborted();
      const centralStart = writer.offset;
      let centralSize = 0;
      for (const c of central) centralSize += c.length;
      if (centralStart > MAX_ZIP32_OFFSET || centralSize > MAX_ZIP32_OFFSET) {
        throw new Error(
          "Archive exceeds the 4 GiB CBZ limit; use Image folder format for galleries this large."
        );
      }
      await writer.write(
        Buffer.concat([
          ...central,
          endOfCentralDirectory(totalEntries, centralStart, centralSize),
        ])
      );
      await writer.flush();
    } catch (error) {
      // The build failed already: a close error must not hide why.
      await Promise.allSettled(pendingReads.values());
      await out.close().catch(() => {});
      throw error;
    }
    await out.close();
    signal?.throwIfAborted();
    await fs.promises.rename(stagingPath, destPath);
  } finally {
    await fs.promises.rm(stagingDir, { recursive: true, force: true });
  }
}
