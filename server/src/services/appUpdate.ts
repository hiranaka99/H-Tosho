import fs from "node:fs";
import path from "node:path";
import {
  type AppUpdateStatus,
  type InstallMode,
  isNewerVersion,
  parseSemver,
  type UpdateReleaseInfo,
} from "../contracts/appUpdate.js";
import { DATA_DIR } from "../db/index.js";
import { isRecord, readField } from "../contracts/guards.js";
import { errMsg } from "../lib/errors.js";

const DEFAULT_REPO = "hiranaka99/H-Tosho";
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const CACHE_TTL_MS = 6 * 60 * 60_000;
const FETCH_TIMEOUT_MS = 12_000;
const MAX_RELEASE_NOTES_CHARS = 16_000;

const DEFAULT_APP_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const RUNNING_TS_SOURCE = import.meta.filename.endsWith(".ts");

interface GitHubReleaseResponse {
  tag_name?: unknown;
  name?: unknown;
  body?: unknown;
  html_url?: unknown;
  published_at?: unknown;
  draft?: unknown;
  prerelease?: unknown;
}

interface CachedReleaseCheck {
  checkedAt: string;
  checkedAtMs: number;
  error: string | null;
  release: UpdateReleaseInfo | null;
}

export interface AppUpdateManagerOptions {
  appRoot?: string;
  dataDir?: string;
  currentVersion?: string;
  nodeVersion?: string;
  env?: NodeJS.ProcessEnv;
  isDevelopment?: boolean;
  repo?: string;
  fetchFn?: typeof fetch;
}

/** A JSON file's parsed contents, untrusted; a missing or malformed file gives null. */
function readJsonSafe(filePath: string): unknown {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return value;
  } catch {
    return null;
  }
}

function readPackageVersion(appRoot: string): string {
  const candidates = [
    path.join(appRoot, "server", "package.json"),
    path.join(appRoot, "package.json"),
  ];
  for (const file of candidates) {
    const version = readField(readJsonSafe(file), "version");
    if (typeof version === "string" && version.trim()) return version.trim();
  }
  return "0.0.0";
}

function detectDocker(env: NodeJS.ProcessEnv): boolean {
  if (env.HTOSHO_IN_DOCKER === "1" || env.HTOSHO_IN_DOCKER === "true")
    return true;
  if (env.HTOSHO_IN_DOCKER === "0" || env.HTOSHO_IN_DOCKER === "false")
    return false;
  if (fs.existsSync("/.dockerenv")) return true;
  if (process.platform === "linux") {
    try {
      const cgroup = fs.readFileSync("/proc/1/cgroup", "utf8");
      if (/(?:docker|containerd|kubepods|podman)/i.test(cgroup)) return true;
    } catch {
      /* ignore */
    }
  }
  return false;
}

export class AppUpdateManager {
  private readonly appRoot: string;
  private readonly dataDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly nodeVersion: string;
  private readonly isDevelopment: boolean;
  private readonly repo: string;
  private readonly fetchFn: typeof fetch;
  private currentVersionOverride?: string;

  private cache: CachedReleaseCheck | null = null;
  private inFlightCheck: Promise<CachedReleaseCheck> | null = null;
  private cachedVersion: string | null = null;
  private cachedInstallMode: InstallMode | null = null;

  constructor(options: AppUpdateManagerOptions = {}) {
    this.env = options.env ?? process.env;
    this.appRoot = path.resolve(options.appRoot ?? DEFAULT_APP_ROOT);
    this.dataDir = path.resolve(
      options.dataDir ?? this.env.HTOSHO_DATA_DIR ?? DATA_DIR
    );
    this.currentVersionOverride = options.currentVersion;
    this.nodeVersion = options.nodeVersion ?? process.versions.node;
    this.isDevelopment = options.isDevelopment ?? RUNNING_TS_SOURCE;
    const rawRepo = (
      options.repo ??
      this.env.HTOSHO_UPDATE_REPO ??
      DEFAULT_REPO
    ).trim();
    this.repo = REPO_PATTERN.test(rawRepo) ? rawRepo : DEFAULT_REPO;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  getCurrentVersion(): string {
    if (this.currentVersionOverride) return this.currentVersionOverride;
    this.cachedVersion ??= readPackageVersion(this.appRoot);
    return this.cachedVersion;
  }

  /** How this copy was installed: Docker, a git checkout, a standalone build or development source. */
  getInstallMode(): InstallMode {
    if (this.cachedInstallMode) return this.cachedInstallMode;
    let mode: InstallMode = "standalone";
    if (detectDocker(this.env)) mode = "docker";
    else if (this.isDevelopment) mode = "development";
    else if (fs.existsSync(path.join(this.appRoot, ".git"))) mode = "git";
    this.cachedInstallMode = mode;
    return mode;
  }

  private buildHeaders(): Record<string, string> {
    const token = this.env.HTOSHO_GITHUB_TOKEN || this.env.GITHUB_TOKEN;
    return {
      Accept: "application/vnd.github+json",
      "User-Agent": `H-Tosho/${this.getCurrentVersion()}`,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  }

  private async runReleaseCheck(): Promise<CachedReleaseCheck> {
    const checkedAt = new Date().toISOString();
    const result = (
      release: UpdateReleaseInfo | null,
      error: string | null = null
    ): CachedReleaseCheck => ({
      checkedAt,
      checkedAtMs: Date.parse(checkedAt),
      error,
      release,
    });

    try {
      const res = await this.fetchFn(
        `https://api.github.com/repos/${this.repo}/releases/latest`,
        {
          headers: this.buildHeaders(),
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        }
      );
      if (res.status === 404) return result(null);
      if (!res.ok) {
        const rateLimited =
          res.status === 403 &&
          res.headers.get("x-ratelimit-remaining") === "0";
        return result(
          null,
          rateLimited
            ? "GitHub API rate limit reached. Try again later or set HTOSHO_GITHUB_TOKEN."
            : `GitHub release check failed (HTTP ${res.status}).`
        );
      }
      const body: unknown = await res.json();
      const data: GitHubReleaseResponse = isRecord(body) ? body : {};
      if (data.draft === true || data.prerelease === true) return result(null);
      const tagName =
        typeof data.tag_name === "string" ? data.tag_name.trim() : "";
      const parsed = parseSemver(tagName);
      if (!parsed)
        return result(
          null,
          `Latest release tag "${tagName || "(empty)"}" is not a valid semantic version.`
        );

      const rawNotes = typeof data.body === "string" ? data.body.trim() : "";
      return result({
        version: `${parsed.major}.${parsed.minor}.${parsed.patch}${parsed.prerelease.length ? `-${parsed.prerelease.join(".")}` : ""}`,
        tagName,
        name:
          typeof data.name === "string" && data.name.trim()
            ? data.name.trim()
            : tagName,
        publishedAt:
          typeof data.published_at === "string" ? data.published_at : null,
        htmlUrl:
          typeof data.html_url === "string" &&
          /^https:\/\//i.test(data.html_url)
            ? data.html_url
            : `https://github.com/${this.repo}/releases/tag/${encodeURIComponent(tagName)}`,
        notes:
          rawNotes.length > MAX_RELEASE_NOTES_CHARS
            ? `${rawNotes.slice(0, MAX_RELEASE_NOTES_CHARS)}\n\n…`
            : rawNotes,
      });
    } catch (error) {
      const timedOut =
        error instanceof Error &&
        (error.name === "AbortError" || error.name === "TimeoutError");
      return result(
        null,
        timedOut ? "Timed out contacting GitHub Releases." : errMsg(error)
      );
    }
  }

  private async ensureChecked(
    force: boolean
  ): Promise<CachedReleaseCheck | null> {
    if (!force && this.env.HTOSHO_UPDATE_CHECK_DISABLED === "1") {
      return this.cache;
    }
    if (
      !force &&
      this.cache &&
      Date.now() - this.cache.checkedAtMs < CACHE_TTL_MS
    ) {
      return this.cache;
    }
    if (!this.inFlightCheck) {
      this.inFlightCheck = this.runReleaseCheck()
        .then((result) => {
          this.cache = result;
          return result;
        })
        .finally(() => {
          this.inFlightCheck = null;
        });
    }
    return this.inFlightCheck;
  }

  async getStatus(options: { force?: boolean } = {}): Promise<AppUpdateStatus> {
    const check = await this.ensureChecked(Boolean(options.force));
    const currentVersion = this.getCurrentVersion();
    const latestRelease = check?.release ?? null;

    return {
      currentVersion,
      nodeVersion: this.nodeVersion,
      installMode: this.getInstallMode(),
      repo: this.repo,
      checkedAt: check?.checkedAt ?? null,
      checkError: check?.error ?? null,
      updateAvailable: isNewerVersion(latestRelease?.version, currentVersion),
      latestRelease,
      dataDirectory: this.dataDir,
    };
  }
}

export const appUpdateManager = new AppUpdateManager();
