import * as React from "react";

/**
 * True on the first render and on any render where one of `deps` differs
 * (by Object.is) from the previous render's, like an effect's dependency
 * check, but during render, so state adjusted in response needs no extra
 * commit. Pass primitives: a value that is new on every render always counts
 * as changed and re-renders without end.
 */
export function useDepsChanged(deps: readonly unknown[]): boolean {
  const [seen, setSeen] = React.useState<readonly unknown[] | null>(null);
  const changed =
    seen === null ||
    seen.length !== deps.length ||
    deps.some((dep, index) => !Object.is(dep, seen[index]));
  if (changed) setSeen(deps);
  return changed;
}
