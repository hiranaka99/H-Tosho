/** The reason a signal aborted with, as an Error (request signals abort with a string). */
export function abortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  return new Error(typeof reason === "string" && reason ? reason : "Aborted");
}

/** Await `promise`, or reject as soon as `signal` aborts (calling `onAbort`
 *  first); the promise itself keeps running for its other awaiters. */
export function awaitWithSignal<V>(
  promise: Promise<V>,
  signal: AbortSignal | undefined,
  onAbort: () => void = () => undefined
): Promise<V> {
  if (!signal) return promise;
  return new Promise<V>((resolve, reject) => {
    const handleAbort = () => {
      onAbort();
      reject(abortError(signal.reason));
    };
    if (signal.aborted) handleAbort();
    else signal.addEventListener("abort", handleAbort, { once: true });
    promise
      .finally(() => signal.removeEventListener("abort", handleAbort))
      .then(resolve, (error: unknown) =>
        reject(error instanceof Error ? error : new Error(String(error)))
      );
  });
}
