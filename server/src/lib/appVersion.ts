import fs from "node:fs";
import path from "node:path";
import { parseJson, readField } from "../contracts/guards.js";

/** This server's version, read once at startup; null when it can't be read. */
export const APP_VERSION: string | null = (() => {
  try {
    // <server>/<src|dist>/lib/ → two levels up is the server package root.
    const version = readField(
      parseJson(
        fs.readFileSync(
          path.join(import.meta.dirname, "..", "..", "package.json"),
          "utf8"
        )
      ),
      "version"
    );
    return typeof version === "string" ? version : null;
  } catch {
    return null;
  }
})();
