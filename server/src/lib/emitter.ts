/** One event's listeners. One that throws is logged; the others and the sender carry on. */
export function createEmitter<A extends unknown[] = []>(name: string) {
  const listeners = new Set<(...args: A) => void>();
  return {
    /** Returns the function that stops listening. */
    on: (listener: (...args: A) => void): (() => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    emit: (...args: A): void => {
      for (const listener of listeners)
        try {
          listener(...args);
        } catch (error) {
          console.error(`[h-tosho] A ${name} listener failed:`, error);
        }
    },
    hasListeners: (): boolean => listeners.size > 0,
  };
}
