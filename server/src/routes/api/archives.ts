import type {
  CbzBrowseReply,
  CbzComicInfoReply,
  CbzImagesReply,
  CbzRootsReply,
  CbzSeriesFilesReply,
  DeletableArchivesReply,
  DeletionRefusal,
  SeriesDeletionReply,
} from "../../contracts/replies.js";
import { Hono, type Context } from "hono";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getDownloaderSettings } from "../../services/settings.js";
import { listOwnSeriesArchives } from "../../services/seriesFiles.js";
import {
  deletableArchives,
  planSeriesFilesDeletion,
  resolveSeriesDeletion,
} from "../../services/seriesDeletion.js";
import {
  imageMime,
  listCbzImages,
  readComicInfo,
  readZipEntryFromDisk,
  type OpenZipFile,
} from "../../lib/cbz.js";
import { mapLimit } from "../../lib/http.js";
import { createPathTranslator } from "../../kavita/libraryPaths.js";
import { parseComicInfo } from "../../downloader/comicinfo.js";

import { errMsg } from "../../lib/errors.js";
import { connectedClient, intParam } from "./helpers.js";
export const api = new Hono();
api.get("/cbz/roots", async (c) => {
  const roots: string[] = [];
  const dl = getDownloaderSettings();
  if (dl.downloadDirectory) roots.push(path.resolve(dl.downloadDirectory));
  for (const root of createPathTranslator().hostRoots())
    roots.push(path.resolve(root));
  const client = connectedClient();
  if (client) {
    try {
      for (const lib of await client.getLibraries()) {
        roots.push(...(lib.paths ?? (lib.path ? [lib.path] : [])));
      }
    } catch {
      /* Kavita unreachable — the download directory is still a valid root */
    }
  }
  // Async stats: library paths may live on network drives, where a blocking
  // statSync would stall the event loop (and every other request) per syscall.
  const unique = [...new Set(roots)];
  const ok = await Promise.all(
    unique.map(async (r) => {
      try {
        return (await fs.promises.stat(r)).isDirectory();
      } catch {
        return false;
      }
    })
  );
  return c.json<CbzRootsReply>({ roots: unique.filter((_, i) => ok[i]) });
});

/** List subdirectories and .cbz files of a directory for the file browser. */
api.get("/cbz/browse", async (c) => {
  const dir = c.req.query("path");
  if (!dir || !path.isAbsolute(dir))
    return c.json({ error: "Absolute directory path required" }, 400);
  const full = path.resolve(dir);
  let entries;
  try {
    // Async read: the browsed directory may be a network drive, where a
    // blocking readdirSync would stall the event loop for the whole syscall.
    entries = await fs.promises.readdir(full, { withFileTypes: true });
  } catch {
    return c.json({ error: "Directory not found or not readable" }, 404);
  }
  const dirs = entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .toSorted((a, b) => a.localeCompare(b));
  const files = entries
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".cbz"))
    .map((e) => e.name)
    .toSorted((a, b) => a.localeCompare(b));
  const parent = path.dirname(full);
  return c.json<CbzBrowseReply>({
    path: full,
    parent: parent === full ? null : parent,
    dirs,
    files,
  });
});

/** Read and parse the ComicInfo.xml embedded in a .cbz (null entry when absent). */
api.get("/cbz/comicinfo", async (c) => {
  let archive: RequestedCbz | null = null;
  let xml: string | null;
  try {
    archive = await openRequestedCbz(c.req.query("path"));
    if (!archive)
      return c.json({ error: "Path must point to an existing .cbz file" }, 400);
    if (!archive.handle) throw archive.error;
    xml = await readComicInfo(archive);
  } catch (e) {
    return c.json({ error: errMsg(e) }, 500);
  } finally {
    await archive?.handle?.close();
  }
  if (!xml)
    return c.json<CbzComicInfoReply>({
      path: archive.path,
      hasEntry: false,
      fields: {},
      order: [],
      raw: null,
    });
  const doc = parseComicInfo(xml);
  return c.json<CbzComicInfoReply>({
    path: archive.path,
    hasEntry: true,
    fields: doc.fields,
    order: doc.order,
    raw: xml,
  });
});

/** List the image entries (pages) of a .cbz in reading order. */
api.get("/cbz/images", async (c) => {
  let archive: RequestedCbz | null = null;
  try {
    archive = await openRequestedCbz(c.req.query("path"));
    if (!archive)
      return c.json({ error: "Path must point to an existing .cbz file" }, 400);
    if (!archive.handle) throw archive.error;
    const images = await listCbzImages(archive);
    return c.json<CbzImagesReply>({ path: archive.path, images });
  } catch (e) {
    return c.json({ error: errMsg(e) }, 500);
  } finally {
    await archive?.handle?.close();
  }
});

/** Serve one page image from a .cbz (positional read of a single entry). */
api.get("/cbz/page", async (c) => {
  const name = c.req.query("name");
  if (!name) {
    return c.json({ error: "Path and entry name are required" }, 400);
  }
  let archive: RequestedCbz | null = null;
  try {
    archive = await openRequestedCbz(c.req.query("path"));
    if (!archive)
      return c.json({ error: "Path and entry name are required" }, 400);
    const mime = imageMime(name);
    if (!mime) return c.json({ error: "Entry is not a recognized image" }, 400);
    const { path: full, stat } = archive;
    const etag = `W/"${createHash("sha1").update(`${full}|${stat.mtimeMs}|${stat.size}|${name}`).digest("base64url").slice(0, 22)}"`;
    const ifNoneMatch = c.req.header("If-None-Match");
    const bare = etag.replace(/^W\//, "");
    if (
      ifNoneMatch &&
      ifNoneMatch.split(",").some((tag) => {
        const t = tag.trim();
        return t === "*" || t.replace(/^W\//, "") === bare;
      })
    ) {
      return new Response(null, {
        status: 304,
        headers: {
          "Cache-Control": "private, max-age=3600",
          ETag: etag,
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    if (!archive.handle) throw archive.error;
    const buf = await readZipEntryFromDisk(archive, name);
    return new Response(buf, {
      status: 200,
      headers: {
        "Content-Type": mime,
        "Cache-Control": "private, max-age=3600",
        ETag: etag,
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (e) {
    return c.json({ error: errMsg(e) }, 404);
  } finally {
    await archive?.handle?.close();
  }
});

type RequestedCbz =
  | OpenZipFile
  | {
      path: string;
      stat: fs.Stats;
      handle?: undefined;
      error: unknown;
    };

/** Validate the same open file whose metadata and ZIP contents the route uses. */
async function openRequestedCbz(
  p: string | undefined
): Promise<RequestedCbz | null> {
  if (!p || !path.isAbsolute(p)) return null;
  const full = path.resolve(p);
  if (!full.toLowerCase().endsWith(".cbz")) return null;

  let handle: fs.promises.FileHandle;
  try {
    // A special file such as a FIFO must not block opening for validation.
    handle = await fs.promises.open(
      full,
      fs.constants.O_RDONLY | fs.constants.O_NONBLOCK
    );
  } catch (error) {
    // Stat alone can still validate a page ETag for an unreadable file.
    const stat = await fs.promises.stat(full).catch(() => null);
    return stat?.isFile() ? { path: full, stat, error } : null;
  }

  const stat = await handle.stat().catch(() => null);
  if (stat?.isFile()) return { path: full, handle, stat };
  await handle.close();
  return null;
}

/** The folder a delete Task would accept for the requested series, or the reply that says why not. */
async function requestedDeletion(c: Context) {
  const id = intParam(c.req.param("id"));
  if (id === null) return c.json({ error: "Invalid series id" }, 400);
  const client = connectedClient();
  if (!client) return c.json({ error: "Kavita not configured" }, 503);
  let series;
  try {
    series = await client.getSeriesById(id);
  } catch (error) {
    return c.json({ error: errMsg(error) }, 404);
  }
  const folder = await resolveSeriesDeletion(
    await client.getLibraries({ fresh: true }),
    series
  );
  return folder.dir === null
    ? c.json<DeletionRefusal>(folder)
    : { id, client, folder };
}

/** What "Delete files" would delete of a series, or why nothing may be deleted. */
api.get("/cbz/series/:id/deletion", async (c) => {
  const request = await requestedDeletion(c);
  if (request instanceof Response) return request;
  const { id, client, folder } = request;
  const plan = await planSeriesFilesDeletion(client, id, folder);
  if (plan.reason !== null)
    return c.json<SeriesDeletionReply>({ dir: null, reason: plan.reason });
  const { own, sideFiles, unlisted, wholeFolder } = plan;
  return c.json<SeriesDeletionReply>({
    dir: folder.dir,
    reason: null,
    own,
    sideFiles,
    unlisted,
    wholeFolder,
  });
});

/** The archives "Delete one file" offers for a series, or why nothing may be deleted. */
api.get("/cbz/series/:id/deletable-archives", async (c) => {
  const request = await requestedDeletion(c);
  if (request instanceof Response) return request;
  const { id, client, folder } = request;
  return c.json<DeletableArchivesReply>({
    dir: folder.dir,
    reason: null,
    ...(await deletableArchives(client, id, folder)),
  });
});

/**
 * List a Kavita series' own .cbz archives on disk (host-side path resolution).
 * `unlisted` are the others in its folder, which Kavita does not record for it.
 */
api.get("/cbz/series/:id", async (c) => {
  const id = intParam(c.req.param("id"));
  if (id === null) return c.json({ error: "Invalid series id" }, 400);
  const client = connectedClient();
  if (!client) return c.json({ error: "Kavita not configured" }, 503);
  const [seriesResult, prefetchedLibs] = await Promise.all([
    client.getSeriesById(id).then(
      (series) => ({ ok: true as const, series }),
      (error: unknown) => ({ ok: false as const, error })
    ),
    client.getLibraries().catch(() => undefined),
  ]);
  if (!seriesResult.ok)
    return c.json({ error: errMsg(seriesResult.error) }, 404);
  const { series } = seriesResult;
  const { dir, reason, files, unlisted } = await listOwnSeriesArchives(
    client,
    prefetchedLibs ?? (await client.getLibraries()),
    series,
    "root"
  );
  // Prefill chapter numbers (merge dialog) from the archives' existing metadata.
  // Bounded: a large series must not open every archive at once.
  const chapterNumbers: Record<string, string> = {};
  if (c.req.query("chapters") !== "false") {
    await mapLimit([...files, ...unlisted], 8, async (f) => {
      try {
        const xml = await readComicInfo(f);
        if (xml) {
          const n = parseComicInfo(xml).fields.Number;
          if (n && n.trim()) chapterNumbers[f] = n.trim();
        }
      } catch {
        // unreadable archive — leave the prefill empty
      }
    });
  }
  const includeFirstImages = c.req.query("includeFirstImages") === "true";
  const firstFile = files[0];
  // Keep the chapter picker usable when the first archive cannot be read.
  const firstImages =
    includeFirstImages && firstFile
      ? await listCbzImages(firstFile).catch(() => null)
      : null;
  return c.json<CbzSeriesFilesReply>({
    seriesId: id,
    name: series.name,
    dir,
    reason,
    files,
    unlisted,
    chapterNumbers,
    ...(includeFirstImages ? { firstImages } : {}),
  });
});
// ---------------- Jobs ----------------
