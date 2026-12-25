/** `Promise.withResolvers`, which the web app's own type settings (ES2023) leave out. */
export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

/** A request or save the test settles by hand. */
export const deferred = <T>(): Deferred<T> => Promise.withResolvers<T>();
