import fs from "node:fs";
import path from "node:path";
import { parseJson, readField } from "../contracts/guards.js";

/** Read the trimmed `version` string from the first readable package.json in `candidates`, or null. */
export function readPackageVersion(...candidates: string[]): string | null {
  for (const file of candidates) {
    try {
      const version = readField(
        parseJson(fs.readFileSync(file, "utf8")),
        "version"
      );
      if (typeof version === "string" && version.trim()) return version.trim();
    } catch {
      /* missing or unreadable candidate */
    }
  }
  return null;
}

/** This server's version, read once at startup; null when it can't be read. */
// <server>/<src|dist>/lib/ → two levels up is the server package root.
export const APP_VERSION: string | null = readPackageVersion(
  path.join(import.meta.dirname, "..", "..", "package.json")
);
