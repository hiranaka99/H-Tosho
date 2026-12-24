/**
 * Runs work with at most `limit` pieces underway at once; the rest wait their
 * turn in order. A slot passes straight to the next piece waiting.
 */
export function createSlots(
  limit: number
): <T>(work: () => Promise<T>) => Promise<T> {
  let inUse = 0;
  const waiting: (() => void)[] = [];
  return async (work) => {
    if (inUse < limit) inUse++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else inUse--;
    }
  };
}
