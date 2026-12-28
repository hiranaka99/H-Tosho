import { archiveTrail } from "../lib/archiveTrail";
import { Item } from "./item";
import { InputGroup } from "./input-group";
import * as React from "react";
import { skipToken, useQuery } from "@tanstack/react-query";
import {
  ArrowUp,
  Check,
  FileArchive,
  FolderOpen,
  HardDrive,
} from "lucide-react";
import { cbzBrowse, cbzRoots } from "../lib/api/cbz";
import { queryKeys } from "../lib/queryKeys";
import { cn, errorMessage } from "../lib/utils";
import { Input, Loading } from "./ui";

/** Join a directory + child using the separator the server's paths actually use. */
const joinPath = (dir: string, name: string): string => {
  if (dir.endsWith("\\") || dir.endsWith("/")) return `${dir}${name}`;
  return `${dir}${dir.includes("\\") ? "\\" : "/"}${name}`;
};
/** Longer folders get a filter; past the render limit only the first matches show. */
const BROWSE_FILTER_THRESHOLD = 30;
const BROWSE_RENDER_LIMIT = 200;

const label = (path: string) =>
  path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
function FolderTrail({
  paths,
  go,
}: {
  paths: string[];
  go: (path: string) => void;
}) {
  if (paths.length < 2) return null;
  return (
    <nav aria-label="Archive path">
      <ol className="flex flex-wrap items-center gap-1 text-xs">
        {paths.map((path, index) => {
          if (paths.length > 4 && index > 0 && index < paths.length - 2) {
            if (index !== 1) return null;
            return (
              <li key="overflow">
                <select
                  className="min-h-11 w-14 rounded-lg border border-border-2 bg-surface px-2"
                  aria-label="Earlier folders"
                  value=""
                  onChange={(event) => go(event.target.value)}
                >
                  <option value="" disabled>
                    …
                  </option>
                  {paths.slice(1, -2).map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
              </li>
            );
          }
          return (
            <li key={path} className="flex min-w-0 items-center gap-1">
              {index > 0 && (
                <span aria-hidden className="text-muted">
                  /
                </span>
              )}
              {index === paths.length - 1 ? (
                <span aria-current="location" className="break-all font-medium">
                  {label(path)}
                </span>
              ) : (
                <button
                  type="button"
                  className="min-h-11 break-all rounded-md px-2 text-primary hover:bg-surface-2"
                  aria-label={"Go to " + path}
                  onClick={() => go(path)}
                >
                  {label(path)}
                </button>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
/** Server folder browser for .cbz files. The caller owns `dir`, so it survives closing the browser. */
export function ArchiveFolderBrowser({
  dir,
  onDirChange,
  onPick,
  fileAction,
  selectedPath,
  openFirstRoot = false,
}: {
  dir: string | null;
  onDirChange: (dir: string | null) => void;
  onPick: (path: string) => void;
  fileAction: "Open" | "Select";
  /** The picked file, when picking selects instead of leaving the browser. */
  selectedPath?: string | null;
  openFirstRoot?: boolean;
}) {
  const roots = useQuery({ queryKey: queryKeys.cbzRoots(), queryFn: cbzRoots });
  const activeDir =
    dir ?? (openFirstRoot ? roots.data?.roots[0] : null) ?? null;
  const listing = useQuery({
    queryKey: ["cbz-browse", activeDir],
    queryFn:
      activeDir != null
        ? ({ signal }) => cbzBrowse(activeDir, { signal })
        : skipToken,
  });
  const [visited, setVisited] = React.useState<string[]>([]);
  const current = listing.data?.path;
  const trail = current
    ? archiveTrail(roots.data?.roots ?? [], visited, current)
    : [];
  if (current && visited.at(-1) !== current) setVisited(trail);
  const [filter, setFilter] = React.useState("");
  // Each folder opens unfiltered.
  const [filteredDir, setFilteredDir] = React.useState(activeDir);
  if (activeDir !== filteredDir) {
    setFilteredDir(activeDir);
    setFilter("");
  }
  const needle = React.useDeferredValue(filter).trim().toLowerCase();
  const shown = React.useMemo(() => {
    if (!listing.data) return null;
    const matches = (name: string) => name.toLowerCase().includes(needle);
    const dirs = listing.data.dirs.filter(matches);
    const files = listing.data.files.filter(matches);
    return {
      total: listing.data.dirs.length + listing.data.files.length,
      matched: dirs.length + files.length,
      dirs: dirs.slice(0, BROWSE_RENDER_LIMIT),
      files: files.slice(0, Math.max(0, BROWSE_RENDER_LIMIT - dirs.length)),
    };
  }, [listing.data, needle]);

  return (
    <div className="flex flex-col gap-2">
      {roots.isPending ? (
        <Loading className="text-xs">Loading library folders…</Loading>
      ) : roots.data && roots.data.roots.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="flex items-center gap-1 text-2xs font-medium uppercase tracking-wider text-muted">
            <HardDrive className="h-3 w-3" /> Roots
          </span>
          {roots.data.roots.map((root) => (
            <button
              key={root}
              type="button"
              onClick={() => onDirChange(root)}
              title={root}
              className={cn(
                "min-h-9 max-w-56 break-all rounded-full border px-2.5 py-1 text-xs transition-colors",
                activeDir === root
                  ? "border-primary bg-primary/10 text-primary"
                  : "border-border-2 hover:border-primary/50 hover:text-foreground"
              )}
            >
              {root}
            </button>
          ))}
        </div>
      ) : (
        <p className="text-xs text-muted">
          No browse roots available — set a download directory in Settings and
          connect Kavita.
        </p>
      )}

      {activeDir && listing.isPending && (
        <Loading className="text-xs">Listing…</Loading>
      )}
      {listing.error && (
        <p className="text-xs text-danger">{errorMessage(listing.error)}</p>
      )}
      {listing.data && shown && (
        <div className="flex flex-col gap-1.5">
          <FolderTrail paths={trail} go={onDirChange} />
          <div className="flex items-center gap-2 text-xs">
            <button
              type="button"
              onClick={() => onDirChange(listing.data.parent)}
              disabled={!listing.data.parent}
              title={listing.data.parent ?? undefined}
              className="flex min-h-9 shrink-0 items-center gap-1 rounded-md border border-border-2 px-3 py-1 text-muted transition-colors hover:text-foreground disabled:opacity-40"
            >
              <ArrowUp className="h-3 w-3" /> Up
            </button>
            <span className="min-w-0 break-all font-mono text-xs text-muted">
              {listing.data.path}
            </span>
          </div>
          {shown.total > BROWSE_FILTER_THRESHOLD && (
            <InputGroup
              clearLabel="Clear folder filter"
              onClear={filter ? () => setFilter("") : undefined}
            >
              <Input
                aria-label="Filter this folder"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder={`Filter ${shown.total} items…`}
                className="text-base lg:text-xs"
              />
            </InputGroup>
          )}
          {shown.matched > BROWSE_RENDER_LIMIT && (
            <p className="text-xs text-muted">
              Showing the first {BROWSE_RENDER_LIMIT} of {shown.matched}. Type
              to narrow the list.
            </p>
          )}
          {shown.matched > 0 ? (
            <ul className="grid max-h-52 grid-cols-1 gap-1 overflow-y-auto sm:grid-cols-2">
              {shown.dirs.map((name) => (
                <Item className="py-0" key={name}>
                  <button
                    type="button"
                    onClick={() =>
                      onDirChange(joinPath(listing.data.path, name))
                    }
                    aria-label={`Open folder ${name}`}
                    className="flex min-h-11 w-full min-w-0 items-center gap-1.5 rounded-md border border-border-2 px-2 py-1 text-left text-xs transition-colors hover:border-primary/50"
                  >
                    <FolderOpen className="h-3.5 w-3.5 shrink-0 text-muted" />
                    <span className="break-all">{name}</span>
                  </button>
                </Item>
              ))}
              {shown.files.map((name) => {
                const path = joinPath(listing.data.path, name);
                const selected = selectedPath === path;
                return (
                  <Item className="py-0" key={path}>
                    <button
                      type="button"
                      aria-pressed={
                        selectedPath === undefined ? undefined : selected
                      }
                      aria-label={`${fileAction} file ${name}`}
                      onClick={() => onPick(path)}
                      className={cn(
                        "flex min-h-11 w-full min-w-0 items-center gap-1.5 rounded-md border px-2 py-1 text-left text-xs transition-colors",
                        selected
                          ? "border-primary bg-primary/10"
                          : "border-border-2 hover:border-primary/50"
                      )}
                    >
                      <FileArchive
                        className={cn(
                          "h-3.5 w-3.5 shrink-0",
                          selected ? "text-primary" : "text-success"
                        )}
                      />
                      <span className="min-w-0 flex-1 break-all">{name}</span>
                      {selected && (
                        <Check className="h-3.5 w-3.5 shrink-0 text-primary" />
                      )}
                    </button>
                  </Item>
                );
              })}
            </ul>
          ) : (
            <p className="text-xs text-muted">
              {shown.total
                ? "Nothing here matches the filter."
                : "No subdirectories or .cbz files here."}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
