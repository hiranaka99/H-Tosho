import fs from "node:fs";

const isArchive = (file: unknown) => String(file).endsWith(".cbz");

/**
 * Watches CBZ file I/O at the filesystem boundary: how many archives are open
 * for reading at the same time before the first write starts, and how many
 * synchronous realpath calls (which block the event loop) touch an archive.
 */
export function watchArchiveIo() {
  const open = fs.promises.open;
  const realpathSync = fs.realpathSync;
  let reading = 0;
  let writeStarted = false;
  const seen = { peakReads: 0, syncRealpaths: 0 };

  fs.promises.open = (async (...args: Parameters<typeof open>) => {
    const [file, flags] = args;
    const read = isArchive(file) && (flags === undefined || flags === "r");
    if (!read && isArchive(file)) writeStarted = true;
    if (read && !writeStarted) {
      reading++;
      seen.peakReads = Math.max(seen.peakReads, reading);
    }
    const counted = read && !writeStarted;
    try {
      const handle = await open(...args);
      if (!counted) return handle;
      const close = handle.close.bind(handle);
      handle.close = async () => {
        reading--;
        return close();
      };
      return handle;
    } catch (error) {
      if (counted) reading--;
      throw error;
    }
  }) as typeof open;
  fs.realpathSync = Object.assign(
    (...args: Parameters<typeof realpathSync>) => {
      if (isArchive(args[0])) seen.syncRealpaths++;
      return realpathSync(...args);
    },
    { native: realpathSync.native }
  ) as typeof realpathSync;

  return {
    seen,
    stop() {
      fs.promises.open = open;
      fs.realpathSync = realpathSync;
    },
  };
}
