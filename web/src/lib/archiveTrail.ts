/** Keep only known server paths on the branch that contains the current listing. */
const normalize = (path: string) =>
  path.replaceAll("\\", "/").replace(/[/]$/, "");
const contains = (ancestor: string, path: string) =>
  normalize(path) === normalize(ancestor) ||
  normalize(path).startsWith(normalize(ancestor) + "/");
export function archiveTrail(
  roots: readonly string[],
  visited: readonly string[],
  current: string
) {
  const root = roots
    .filter((path) => contains(path, current))
    .toSorted((a, b) => b.length - a.length)[0];
  if (!root) return [current];
  const branch = new Map<string, string>();
  for (const path of [root, ...visited, current]) {
    if (contains(root, path) && contains(path, current))
      branch.set(normalize(path), path);
  }
  return [...branch.values()].toSorted(
    (a, b) => normalize(a).length - normalize(b).length
  );
}
