import * as React from "react";
import {
  ChevronDown,
  Ellipsis,
  ExternalLink,
  Pencil,
  Search,
  Trash2,
} from "lucide-react";
import type { DoujinSource } from "../../lib/api/doujin";
import { cn, timeAgo } from "../../lib/utils";
import { Badge, Button, Select } from "../../components/ui";
import { Checkbox } from "../../components/checkbox";
import { Cover } from "../../components/Cover";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../components/dropdown-menu";
import { PageCountPill } from "../../components/PageCountPill";
import { Switch } from "../../components/switch";
import {
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../../components/table";
import { WatchedReveal } from "../../components/WatchedMotion";
import {
  FOLLOWING_INTERVAL_MINUTES,
  storedFollowingInterval,
  type FollowingInterval,
  type WatchedSearch,
  type WatchedSearchResultItem,
} from "../../../../server/src/contracts/following";
import { watchRulesFor } from "../../../../server/src/contracts/watchRules";
import { DATE_TIME_FORMAT } from "../../lib/format";
import { formatCheckTime } from "./FollowingCheckStatus";
import { SOURCE_LABELS } from "./state";
import { WatchEditor, cadenceLabel } from "./WatchEditor";
import { useWatchRow, type WatchRows } from "./watchRowState";

/** Narrow tables keep the name, finds, switch and menu; the rest moves under the name. */
const COLUMNS =
  "grid grid-cols-[2.75rem_minmax(0,1fr)_3.25rem_3.75rem_2.75rem] items-center @4xl:grid-cols-[2.75rem_minmax(0,1fr)_6rem_11rem_7.5rem_7rem_4.5rem_3.75rem_2.75rem]";
const WIDE = "hidden @4xl:block";

export interface WatchRowActions {
  openSearch: (source: DoujinSource, query: string) => void;
  setPaused: (watch: WatchedSearch, paused: boolean) => void;
  setInterval: (
    watch: WatchedSearch,
    minutes: FollowingInterval | null
  ) => void;
  requestRemove: (watch: WatchedSearch) => void;
  select: (id: number, selected: boolean) => void;
  rows: WatchRows;
  refreshWatches: () => Promise<unknown>;
}

/** A checkbox whose whole cell is the hit area. */
function SelectCell({
  as: Cell,
  ...props
}: { as: typeof TableHead | typeof TableCell } & React.ComponentProps<
  typeof Checkbox
>) {
  return (
    <Cell className="px-0">
      <label className="flex h-11 w-11 cursor-pointer items-center justify-center">
        <Checkbox {...props} />
      </label>
    </Cell>
  );
}

export function WatchTableHeader({
  selection,
  onSelectAll,
}: {
  selection: "none" | "some" | "all";
  onSelectAll: (selected: boolean) => void;
}) {
  return (
    <TableHeader className="block border-b border-border">
      <TableRow className={COLUMNS}>
        <SelectCell
          as={TableHead}
          aria-label="Select all watches"
          ref={(input) => {
            if (input) input.indeterminate = selection === "some";
          }}
          checked={selection === "all"}
          onChange={(event) => onSelectAll(event.target.checked)}
        />
        <TableHead className="pl-0 @4xl:pl-2">Watch</TableHead>
        <TableHead className={WIDE}>Source</TableHead>
        <TableHead className={WIDE}>Check interval</TableHead>
        <TableHead className={WIDE}>Last check</TableHead>
        <TableHead className={WIDE}>Next check</TableHead>
        <TableHead className="px-0 text-center">Finds</TableHead>
        <TableHead className="px-0 text-center">Active</TableHead>
        <TableHead className="px-0">
          <span className="sr-only">Actions</span>
        </TableHead>
      </TableRow>
    </TableHeader>
  );
}

function CheckTime({ iso, children }: { iso: string; children: string }) {
  return (
    <time dateTime={iso} title={DATE_TIME_FORMAT.format(new Date(iso))}>
      {children}
    </time>
  );
}

function NextCheck({ watch }: { watch: WatchedSearch }) {
  if (watch.pausedAt) return "Paused";
  if (watch.needsAccount) return "Needs account";
  if (watch.effectiveIntervalMinutes === 0) return "Automatic checks off";
  if (!watch.nextCheckAt) return "Not scheduled";
  return (
    <CheckTime iso={watch.nextCheckAt}>
      {formatCheckTime(watch.nextCheckAt)}
    </CheckTime>
  );
}

function LatestFind({
  find,
  source,
  openSearch,
}: {
  find: WatchedSearchResultItem;
  source: DoujinSource;
  openSearch: WatchRowActions["openSearch"];
}) {
  const content = (
    <>
      <Cover
        url={find.coverUrl}
        title={find.title}
        className="h-10 w-8 shrink-0 rounded"
      />
      <span className="min-w-0 flex-1 break-words text-left line-clamp-2">
        {find.title}
      </span>
      <PageCountPill pageCount={find.pageCount} />
      {find.url && (
        <ExternalLink
          aria-hidden="true"
          className="h-3.5 w-3.5 shrink-0 text-muted"
        />
      )}
    </>
  );
  const className =
    "flex min-h-11 w-full items-center gap-2 rounded px-1 text-foreground hover:bg-surface-2 hover:underline";
  return find.url ? (
    <a href={find.url} target="_blank" rel="noreferrer" className={className}>
      {content}
    </a>
  ) : (
    <button
      type="button"
      className={className}
      onClick={() => openSearch(source, find.galleryId)}
      aria-label={`Search for ${find.title} on ${SOURCE_LABELS[source]}`}
    >
      {content}
    </button>
  );
}

function WatchMenu({
  watch,
  name,
  triggerRef,
  disabled,
  onEdit,
  actions,
}: {
  watch: WatchedSearch;
  name: string;
  triggerRef: React.RefObject<HTMLButtonElement | null>;
  disabled: boolean;
  onEdit: () => void;
  actions: WatchRowActions;
}) {
  // Runs once the menu has closed and focus is back on the button, so an
  // editor or dialog it opens can take focus and later return it here.
  const chosen = React.useRef<(() => void) | null>(null);
  const choose = (action: () => void) => () => {
    chosen.current = action;
  };
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          ref={triggerRef}
          size="icon"
          variant="ghost"
          className="h-11 w-11"
          aria-label={`Actions for ${name}`}
          disabled={disabled}
        >
          <Ellipsis aria-hidden="true" className="h-4 w-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        className="w-48"
        onCloseAutoFocus={(event) => {
          const action = chosen.current;
          if (!action) return;
          chosen.current = null;
          event.preventDefault();
          triggerRef.current?.focus({ preventScroll: true });
          action();
        }}
      >
        <DropdownMenuItem
          onSelect={choose(() => actions.openSearch(watch.source, watch.query))}
        >
          <Search aria-hidden="true" className="size-4" />
          Open in Search
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={choose(onEdit)}>
          <Pencil aria-hidden="true" className="size-4" />
          Edit watch
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          danger
          onSelect={choose(() => actions.requestRemove(watch))}
        >
          <Trash2 aria-hidden="true" className="size-4" />
          Remove watch
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * One saved watch in the Watches table: its own row group, so the editor and
 * latest finds open right below it. Memoized with row-scoped props, so a
 * change to another watch leaves it alone.
 */
export const WatchRow = React.memo(function WatchRow({
  watch: w,
  selected,
  watchesError,
  globalInterval,
  actions,
}: {
  watch: WatchedSearch;
  selected: boolean;
  watchesError: boolean;
  globalInterval: number;
  actions: WatchRowActions;
}) {
  const { rows } = actions;
  const { expanded, editor, pending, error } = useWatchRow(rows, w.id);
  const menuButton = React.useRef<HTMLButtonElement>(null);
  const closeEditor = () => {
    if (editor && rows.closeEditor(editor)) menuButton.current?.focus();
  };
  const name = w.displayName ?? w.query;
  const source = SOURCE_LABELS[w.source];
  const finds = w.lastResults.length;
  return (
    <tbody
      role="rowgroup"
      data-watched-search-id={w.id}
      aria-busy={pending}
      className={cn(
        "cv-row block border-b border-border transition-colors last:border-b-0 hover:bg-surface-2/40",
        selected && "bg-primary/10 hover:bg-primary/10"
      )}
    >
      <TableRow className={cn(COLUMNS, "py-1")}>
        <SelectCell
          as={TableCell}
          aria-label={`Select ${name}`}
          checked={selected}
          onChange={(event) => actions.select(w.id, event.target.checked)}
        />
        <TableCell className="py-1 pl-0 text-xs @4xl:pl-2">
          <button
            type="button"
            onClick={() => actions.openSearch(w.source, w.query)}
            title={`Open in search tab: ${w.query}`}
            aria-label={`Search “${name}” on ${source}${w.displayName ? ` · Query: ${w.query}` : ""}`}
            className="flex max-w-full items-center text-left text-sm font-medium text-primary underline-offset-2 hover:underline"
          >
            <span className="break-words line-clamp-2">{name}</span>
          </button>
          {w.displayName && <p className="break-words text-muted">{w.query}</p>}
          <p className="text-muted @4xl:hidden">
            {source}
            {w.effectiveIntervalMinutes > 0 &&
              ` · ${cadenceLabel(w.effectiveIntervalMinutes)}`}
            {" · "}
            {w.nextCheckAt && !w.pausedAt && !w.needsAccount && "next "}
            <NextCheck watch={w} />
          </p>
          {w.needsAccount && (
            <p className="break-words text-warning">
              {watchRulesFor(w.source).account?.waiting}
            </p>
          )}
          {w.lastError && (
            <p className="break-words text-warning">
              {w.lastFailedAt
                ? `Last attempt failed ${timeAgo(w.lastFailedAt)}: `
                : ""}
              {w.lastError}
            </p>
          )}
          {error !== null && (
            <p role="alert" className="break-words text-sm text-danger">
              {error}
            </p>
          )}
        </TableCell>
        <TableCell className={WIDE}>
          <Badge tone="muted">{source}</Badge>
        </TableCell>
        <TableCell className={WIDE}>
          <Select
            aria-label={`Check interval for ${name}`}
            className="h-11 border-transparent bg-transparent px-2 hover:border-border-2 hover:bg-surface-2"
            value={w.intervalMinutes === null ? "" : String(w.intervalMinutes)}
            // The open editor holds its own draft of the interval.
            disabled={watchesError || editor !== null}
            onChange={(event) =>
              actions.setInterval(
                w,
                event.target.value
                  ? storedFollowingInterval(Number(event.target.value))
                  : null
              )
            }
          >
            <option value="">
              {globalInterval === 0
                ? "Off (default)"
                : `${cadenceLabel(globalInterval)} (default)`}
            </option>
            {FOLLOWING_INTERVAL_MINUTES.map((minutes) => (
              <option key={minutes} value={minutes}>
                {cadenceLabel(minutes)}
              </option>
            ))}
          </Select>
        </TableCell>
        <TableCell className={cn(WIDE, "text-muted")}>
          {w.lastCheckedAt ? (
            <CheckTime iso={w.lastCheckedAt}>
              {timeAgo(w.lastCheckedAt)}
            </CheckTime>
          ) : (
            "Not checked yet"
          )}
          {!!w.lastNewCount && (
            <span className="text-primary"> · {w.lastNewCount} new</span>
          )}
        </TableCell>
        <TableCell className={cn(WIDE, "text-muted")}>
          <NextCheck watch={w} />
        </TableCell>
        <TableCell className="px-0 text-center tabular-nums">
          {finds > 0 ? (
            <Button
              size="sm"
              variant="ghost"
              className="h-11 min-w-11 gap-1 px-1 text-sm text-foreground"
              aria-expanded={expanded}
              aria-controls={`watched-results-${w.id}`}
              aria-label={`${expanded ? "Hide" : "Show"} ${finds} latest finds for ${w.query}`}
              onClick={() => rows.toggleExpanded(w.id)}
            >
              {finds}
              <ChevronDown
                aria-hidden="true"
                className={cn(
                  "h-3.5 w-3.5 transition-transform duration-150",
                  expanded && "rotate-180"
                )}
              />
            </Button>
          ) : (
            <span className="text-muted">0</span>
          )}
        </TableCell>
        <TableCell className="px-0 text-center">
          <Switch
            className="h-11 align-middle"
            aria-label={`Check ${name} automatically`}
            checked={w.pausedAt === null}
            disabled={watchesError}
            // Shown at once; a click while it saves is ignored, so focus stays put.
            onCheckedChange={(active) => actions.setPaused(w, !active)}
          />
        </TableCell>
        <TableCell className="px-0">
          <WatchMenu
            watch={w}
            name={name}
            triggerRef={menuButton}
            disabled={pending}
            onEdit={() => rows.openEditor(w.id)}
            actions={actions}
          />
        </TableCell>
      </TableRow>
      {editor && (
        <TableRow className="block">
          <TableCell className="block px-3 pb-3 @4xl:pl-13">
            <WatchEditor
              watch={w}
              globalInterval={globalInterval}
              onClose={closeEditor}
              onRefresh={actions.refreshWatches}
            />
          </TableCell>
        </TableRow>
      )}
      {finds > 0 && (
        <TableRow className="block" aria-hidden={!expanded}>
          <TableCell className="block px-3 text-xs @4xl:pl-13">
            <WatchedReveal id={`watched-results-${w.id}`} open={expanded}>
              {() => (
                <div className="flex flex-col gap-1.5 border-t border-border py-2">
                  {w.lastFindsAt && (
                    <p className="text-muted">Found {timeAgo(w.lastFindsAt)}</p>
                  )}
                  {w.lastResults.map((find) => (
                    <LatestFind
                      key={find.galleryId}
                      find={find}
                      source={w.source}
                      openSearch={actions.openSearch}
                    />
                  ))}
                </div>
              )}
            </WatchedReveal>
          </TableCell>
        </TableRow>
      )}
    </tbody>
  );
});
