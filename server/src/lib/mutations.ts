import { pathContains, realpathJs } from "./paths.js";
import fs from "node:fs";
import path from "node:path";

/** FIFO ownership of resources. '*' conflicts with every resource. */
export class MutationCoordinator {
  private active = new Set<string>();
  private waiting: { keys: string[]; start: () => void }[] = [];

  run<T>(
    resources: readonly string[],
    operation: () => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    const keys = [...new Set(resources.length ? resources : ["*"])];
    const abortError = () => {
      const reason: unknown = signal?.reason;
      return reason instanceof Error
        ? reason
        : new Error(typeof reason === "string" && reason ? reason : "Aborted");
    };
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      const entry = {
        keys,
        start: () => {
          signal?.removeEventListener("abort", abort);
          if (signal?.aborted) {
            reject(abortError());
            return;
          }
          keys.forEach((key) => this.active.add(key));
          void Promise.resolve()
            .then(operation)
            .then(resolve, reject)
            .finally(() => {
              keys.forEach((key) => this.active.delete(key));
              this.drain();
            });
        },
      };
      const abort = () => {
        const index = this.waiting.indexOf(entry);
        if (index >= 0) {
          this.waiting.splice(index, 1);
          reject(abortError());
          this.drain();
        }
      };
      signal?.addEventListener("abort", abort, { once: true });
      this.waiting.push(entry);
      this.drain();
    });
  }

  private conflicts(a: readonly string[], b: readonly string[]): boolean {
    return (
      a.includes("*") ||
      b.includes("*") ||
      a.some((left) =>
        b.some(
          (right) =>
            left === right ||
            (path.isAbsolute(left) &&
              path.isAbsolute(right) &&
              (pathContains(left, right) || pathContains(right, left)))
        )
      )
    );
  }

  isBusy(resource: string): boolean {
    return (
      (this.active.size > 0 && this.conflicts([resource], [...this.active])) ||
      this.waiting.some((entry) => this.conflicts([resource], entry.keys))
    );
  }

  private drain(): void {
    const blocked: string[] = [];
    for (let index = 0; index < this.waiting.length;) {
      const next = this.waiting[index];
      if (
        (this.active.size && this.conflicts(next.keys, [...this.active])) ||
        (blocked.length && this.conflicts(next.keys, blocked))
      ) {
        blocked.push(...next.keys);
        index++;
      } else {
        this.waiting.splice(index, 1);
        next.start();
      }
    }
  }
}

/** Try the archive first, then its ancestors if it hasn't been published yet or just moved. */
function* archiveAncestors(absolute: string) {
  const missing: string[] = [];
  for (let current = absolute; ;) {
    yield { current, missing };
    const parent = path.dirname(current);
    if (parent === current) return;
    missing.unshift(path.basename(current));
    current = parent;
  }
}

function resourceKey(resolved: string, missing: string[] = []): string {
  const file = path.join(resolved, ...missing);
  return process.platform === "win32" ? file.toLowerCase() : file;
}

/** The nearest existing ancestor keeps a missing archive under a link at the same identity. */
export function archiveResource(file: string): string {
  const absolute = path.resolve(file);
  for (const { current, missing } of archiveAncestors(absolute)) {
    try {
      return resourceKey(fs.realpathSync(current), missing);
    } catch {
      continue;
    }
  }
  return resourceKey(absolute);
}

// realpathJs is the same JS resolver as fs.realpathSync, so both variants
// produce identical identities.

/** Non-blocking archiveResource for large batches; identical results. */
export async function archiveResourceAsync(file: string): Promise<string> {
  const absolute = path.resolve(file);
  for (const { current, missing } of archiveAncestors(absolute)) {
    try {
      return resourceKey(await realpathJs(current), missing);
    } catch {
      continue;
    }
  }
  return resourceKey(absolute);
}

export const libraryMutations = new MutationCoordinator();
export const archiveMutations = new MutationCoordinator();
