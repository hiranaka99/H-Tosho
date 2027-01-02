import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";

/**
 * Create a temporary directory removed automatically when `t` finishes (or on
 * process exit for file-scoped fixtures).
 */
export function makeTempDir(prefix: string, t?: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const clean = () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      /* ignore Windows file-lock leftovers */
    }
  };
  if (t) t.after(clean);
  else process.once("exit", clean);
  return dir;
}
