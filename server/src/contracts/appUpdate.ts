import {
  isBoolean,
  isString,
  literal,
  nullable,
  objectOf,
  type Guard,
} from "./guards.js";
/**
 * Shared contract and version rules for the update notice.
 * Imported by both the server and the web frontend (no Node/browser I/O).
 */

export const INSTALL_MODES = [
  "docker",
  "git",
  "standalone",
  "development",
] as const;
export type InstallMode = (typeof INSTALL_MODES)[number];

export interface UpdateReleaseInfo {
  version: string;
  tagName: string;
  name: string;
  publishedAt: string | null;
  htmlUrl: string;
  notes: string;
}

export interface AppUpdateStatus {
  currentVersion: string;
  nodeVersion: string;
  installMode: InstallMode;
  repo: string;
  checkedAt: string | null;
  checkError: string | null;
  updateAvailable: boolean;
  latestRelease: UpdateReleaseInfo | null;
  /** Where the database and settings live, which an update keeps. */
  dataDirectory: string;
}

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

const SEMVER_RE =
  /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemver(
  raw: string | null | undefined
): ParsedSemver | null {
  if (!raw) return null;
  const match = SEMVER_RE.exec(raw.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".").filter(Boolean) : [],
  };
}

/** Standard SemVer 2.0.0 comparison (-1 if a < b, 0 if equal, 1 if a > b). Returns null if either is invalid. */
export function compareSemver(
  a: string | null | undefined,
  b: string | null | undefined
): -1 | 0 | 1 | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ai = pa.prerelease[i];
    const bi = pb.prerelease[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) < Number(bi) ? -1 : 1;
    if (aNum) return -1;
    if (bNum) return 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

export function isNewerVersion(
  candidate: string | null | undefined,
  current: string | null | undefined
): boolean {
  return compareSemver(candidate, current) === 1;
}

const isUpdateReleaseInfo: Guard<UpdateReleaseInfo> = objectOf({
  version: isString,
  tagName: isString,
  name: isString,
  publishedAt: nullable(isString),
  htmlUrl: isString,
  notes: isString,
});

export const isAppUpdateStatus: Guard<AppUpdateStatus> = objectOf({
  currentVersion: isString,
  nodeVersion: isString,
  installMode: literal(...INSTALL_MODES),
  repo: isString,
  checkedAt: nullable(isString),
  checkError: nullable(isString),
  updateAvailable: isBoolean,
  latestRelease: nullable(isUpdateReleaseInfo),
  dataDirectory: isString,
});
