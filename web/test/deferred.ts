/**
 * `Promise.withResolvers`, typed explicitly because `oxlint --type-aware` checks
 * `web/test/` with `web/tsconfig.json`'s ES2023 lib rather than `tsconfig.node.json`.
 */
export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

/** A request or save the test settles by hand. */
export const deferred = <T>(): Deferred<T> => Promise.withResolvers<T>();
