import type Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

/**
 * The database copies written before an upgrade. The bootstrapper reads them
 * too, so nothing here may load the database driver.
 */

const COPIES_KEPT = 2;
const COPY_NAME = /^htosho-\d{4}-\d{2}-\d{2}T[\d-]+Z\.db$/;
/** A copy still being written, or left behind by a process that was killed. */
const PARTIAL_SUFFIX = ".partial";

/** The copy could not be written, and the database has not been touched. */
export class UpgradeCopyError extends Error {
  constructor(folder: string, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(
      `H-Tosho stopped because it could not copy the database to ${folder} before upgrading it: ${reason}. ` +
        "The database has not been changed. Make sure the folder is writable and the disk has free space, then start H-Tosho again.",
      { cause }
    );
    this.name = "UpgradeCopyError";
  }
}

const copiesFolder = (dataDir: string): string => path.join(dataDir, "backups");

/** The full paths of the copies in the data folder, oldest first. */
export function listUpgradeCopies(dataDir: string): string[] {
  const folder = copiesFolder(dataDir);
  try {
    return fs
      .readdirSync(folder)
      .filter((name) => COPY_NAME.test(name))
      .toSorted()
      .map((name) => path.join(folder, name));
  } catch {
    return []; // no copy was ever made
  }
}

/**
 * Write a consistent copy of the open database, including what is still in its
 * WAL, and keep only the last copies. Throws `UpgradeCopyError` when the copy
 * can't be written.
 */
export function writeUpgradeCopy(
  sqlite: Database.Database,
  dataDir: string
): void {
  const folder = copiesFolder(dataDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const copy = path.join(folder, `htosho-${stamp}.db`);
  const partial = copy + PARTIAL_SUFFIX;
  try {
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    for (const name of fs.readdirSync(folder))
      if (
        name.endsWith(PARTIAL_SUFFIX) &&
        COPY_NAME.test(name.slice(0, -PARTIAL_SUFFIX.length))
      )
        fs.rmSync(path.join(folder, name), { force: true });
    // SQLite writes into an existing empty file, so the copy, which holds
    // passwords and API keys, is never readable by others, not even briefly.
    const file = fs.openSync(partial, "wx", 0o600);
    try {
      sqlite.prepare("VACUUM INTO ?").run(partial);
      fs.fsyncSync(file);
    } finally {
      fs.closeSync(file);
    }
    fs.renameSync(partial, copy);
  } catch (error) {
    try {
      fs.rmSync(partial, { force: true });
    } catch {
      /* the next copy removes it */
    }
    throw new UpgradeCopyError(folder, error);
  }
  console.log(`[h-tosho] copied the database to ${copy} before upgrading it`);

  // The new copy always stays, even if the clock went back since the others.
  const older = listUpgradeCopies(dataDir).filter((other) => other !== copy);
  for (const expired of older.slice(0, 1 - COPIES_KEPT)) {
    try {
      fs.rmSync(expired, { force: true });
    } catch (error) {
      console.warn(`[h-tosho] could not delete old copy ${expired}:`, error);
    }
  }
}
