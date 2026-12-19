import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { errnoCode } from "../contracts/guards.js";

/** Last path segment, tolerant of both separator styles (works cross-platform). */
export function lastSegment(p: string): string {
  return (
    p
      .split(/[\\/]+/)
      .filter(Boolean)
      .pop() ?? ""
  );
}

const normalize = (value: string) =>
  value.replace(/\\/g, "/").replace(/\/+$/, "");

/** True when candidate is root itself or a descendant, never merely a shared prefix. */
export function pathContains(root: string, candidate: string): boolean {
  const normalizedRoot = normalize(root);
  const normalizedCandidate = normalize(candidate);
  return (
    normalizedCandidate === normalizedRoot ||
    normalizedCandidate.startsWith(`${normalizedRoot}/`)
  );
}

const unreachablePathCodes = new Set([
  "EACCES",
  "EPERM",
  "ENOENT",
  "ENOTDIR",
  "ELOOP",
  "EIO",
  "ESTALE",
  "ENODEV",
  "ENOTCONN",
]);

export function isPathUnreachable(error: unknown): boolean {
  const code = errnoCode(error);
  return code !== undefined && unreachablePathCodes.has(code);
}

export function safeRealpath(value: string): string {
  try {
    return fs.realpathSync(value);
  } catch {
    return value;
  }
}

/**
 * The path as the filesystem spells it: links resolved and, on Windows, letter
 * case and short names replaced by the folder names on disk. Two spellings of
 * one folder compare equal, so a containment check is not fooled by Kavita
 * reporting `Z:MANGA` for `Z:Manga`. Falls back to the path as given.
 */
export function canonicalPath(value: string): string {
  try {
    return fs.realpathSync.native(value);
  } catch {
    return safeRealpath(value);
  }
}

/**
 * The JS realpath resolver (callback `fs.realpath`, as `fs.realpathSync` and
 * `safeRealpath` use), promisified. `fs.promises.realpath` is the native
 * resolver (`realpathSync.native`) and can spell Windows paths differently
 * from identities stored so far, so the two are never mixed for one identity.
 */
export const realpathJs = promisify(fs.realpath);

export async function safeRealpathAsync(value: string): Promise<string> {
  try {
    return await realpathJs(value);
  } catch {
    return value;
  }
}

/** Whether `file` exists, without throwing. */
export const pathExists = (file: string): Promise<boolean> =>
  fs.promises.access(file).then(
    () => true,
    () => false
  );

// canonicalPathAsync: each fallback step mirrors canonicalPath so both
// variants spell paths identically.

/** Non-blocking canonicalPath: a network-drive realpath never blocks the event loop. */
export async function canonicalPathAsync(value: string): Promise<string> {
  try {
    return await fs.promises.realpath(value);
  } catch {
    return safeRealpathAsync(value);
  }
}

/**
 * `safeRealpathAsync()` for many paths that share folders, such as the archives
 * of a library. Resolving a path asks the disk about every folder above it, so
 * resolving each archive on its own repeats the same questions thousands of
 * times. Here each path, and each folder above it, is looked at once: one that
 * is not a symbolic link lies where its parent does, under its own name, so
 * only links are resolved. The answers are remembered for as long as the
 * returned function is kept; keep it no longer than they can be trusted.
 */
export function realpathMemo(): (value: string) => Promise<string> {
  const known = new Map<string, Promise<string>>();
  const inspect = async (value: string): Promise<string> => {
    const parent = path.dirname(value);
    if (parent !== value) {
      try {
        if (!(await fs.promises.lstat(value)).isSymbolicLink())
          return path.join(await resolve(parent), path.basename(value));
      } catch {
        /* missing or unreadable */
      }
    }
    return safeRealpathAsync(value);
  };
  const resolve = (value: string): Promise<string> => {
    const seen = known.get(value);
    if (seen) return seen;
    const pending = inspect(value);
    known.set(value, pending);
    return pending;
  };
  return (value) => resolve(path.resolve(value));
}
