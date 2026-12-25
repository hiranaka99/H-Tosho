import { fetchJsonRetry } from "../lib/http.js";
import type {
  MetadataFetchOptions,
  MetadataProvider,
  MediaType,
  ProviderCredentials,
  SeriesMetadata,
  SearchResult,
} from "./types.js";
import {
  isRecord,
  mismatchPath,
  readField,
  type Guard,
} from "../contracts/guards.js";

/** The titles that are not blank, trimmed and without repeats. */
export function distinctTitles(
  titles: ReadonlyArray<string | null | undefined>
): string[] {
  return [...new Set(titles.flatMap((title) => title?.trim() || []))];
}

/**
 * Base class offering shared HTTP helpers for providers. Concrete providers
 * extend this and implement the `MetadataProvider` interface.
 */
export abstract class BaseProvider implements MetadataProvider {
  abstract id: string;
  abstract name: string;
  abstract color: string;
  helpUrl?: string;
  abstract supportedTypes: MediaType[];
  abstract requiresCredentials: boolean;

  abstract search(
    query: string,
    type?: MediaType,
    signal?: AbortSignal
  ): Promise<SearchResult[]>;
  abstract getSeriesMetadata(
    providerSeriesId: string,
    signal?: AbortSignal,
    opts?: MetadataFetchOptions
  ): Promise<SeriesMetadata>;

  protected credentials: ProviderCredentials = {};

  setCredentials(credentials: ProviderCredentials): void {
    this.credentials = { ...credentials };
  }

  protected abstract baseUrl: string;

  /** Extract a short human-readable error detail from an API response body. */
  protected describeError(status: number, data: unknown): string {
    let detail = "";
    if (data && typeof data === "object") {
      const o: object = data;
      const errors = readField(o, "errors");
      const first: unknown = Array.isArray(errors) ? errors[0] : undefined;
      const firstError = isRecord(first) ? first : undefined;
      const rawDetail =
        readField(o, "message") ??
        readField(o, "detail") ??
        firstError?.message ??
        firstError?.detail ??
        "";
      detail =
        typeof rawDetail === "string" ||
        typeof rawDetail === "number" ||
        typeof rawDetail === "boolean"
          ? String(rawDetail)
          : "";
    } else if (typeof data === "string") {
      detail = data;
    }
    return `${this.name} request failed (HTTP ${status})${detail ? `: ${detail.slice(0, 240)}` : ""}`;
  }

  /** GET a JSON path and narrow the reply with `guard`; a reply that fails it is an error naming the field. */
  protected async get<T>(
    path: string,
    guard: Guard<T>,
    init: RequestInit = {},
    timeoutMs = 20_000
  ): Promise<T> {
    const url = this.baseUrl.replace(/\/+$/, "") + path;
    const res = await fetchJsonRetry(url, init, timeoutMs);
    if (res.status >= 400) {
      throw new Error(this.describeError(res.status, res.data));
    }
    if (guard(res.data)) return res.data;
    const field = mismatchPath(guard, res.data);
    throw new Error(
      `${this.name} sent an unexpected response for ${path.split("?")[0]} (${field})`
    );
  }

  abstract testConnection(): Promise<void>;
}
