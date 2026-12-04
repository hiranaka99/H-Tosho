/**
 * The path rules a Kavita-reported path follows on Kavita's own filesystem,
 * shared by Library Path Mapping translation and settings validation so the
 * settings screen never accepts two mappings translation treats as one root.
 * A leaf: it imports nothing, so the settings module can use it at runtime
 * without an import cycle through the Kavita path module.
 */

export const toPosix = (p: string): string => p.replace(/\\/g, "/");

/** The path with forward slashes and no trailing separator. */
export const toPosixRoot = (p: string): string =>
  toPosix(p).replace(/\/+$/, "");

/**
 * Whether Kavita's filesystem compares this path case-insensitively: Windows
 * drive paths (a bare drive included) and UNC paths do, POSIX paths do not.
 */
export function remoteIgnoresCase(p: string): boolean {
  const base = toPosixRoot(p);
  return /^[a-z]:(?:\/|$)/i.test(base) || base.startsWith("//");
}

/** Two Kavita roots are the same root exactly when their keys are equal. */
export function remoteRootKey(root: string): string {
  const base = toPosixRoot(root);
  return remoteIgnoresCase(base) ? base.toLowerCase() : base;
}

/** A `..` or `.` segment, which no Kavita path is trusted to carry. */
export const hasDotSegment = (p: string): boolean =>
  toPosix(p)
    .split("/")
    .some((segment) => segment === ".." || segment === ".");
