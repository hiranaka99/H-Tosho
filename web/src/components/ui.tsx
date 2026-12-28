import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import {
  Loader2,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  XCircle,
} from "lucide-react";
import { cn, PROVIDER_COLORS, PROVIDER_NAMES } from "../lib/utils";
import { useMediaQuery } from "../lib/useMediaQuery";
import { usePrefetchIntent } from "../lib/usePrefetchIntent";
import { useSelectionIndicator } from "../lib/useSelectionIndicator";

const buttonVariants = cva(
  "ui-button inline-flex min-w-0 select-none [&>svg]:shrink-0 items-center justify-center gap-2 rounded-lg text-center text-sm font-medium leading-tight " +
    "disabled:pointer-events-none disabled:opacity-50",
  {
    variants: {
      variant: {
        default:
          "ui-button-raised bg-primary-button text-white hover:bg-primary-button-hover",
        outline:
          "ui-button-raised border border-border-2 bg-surface text-foreground hover:bg-surface-2",
        ghost: "text-muted hover:bg-surface-2 hover:text-foreground",
        danger:
          "ui-button-raised bg-danger text-white hover:opacity-90 dark:text-background",
        secondary:
          "ui-button-raised bg-surface-2 text-foreground hover:bg-border/60",
      },
      size: {
        default: "h-9 px-3",
        sm: "h-9 px-2.5 text-xs",
        lg: "h-10 px-4",
        icon: "ui-button-icon h-9 w-9 p-0",
      },
    },
    defaultVariants: { variant: "default", size: "default" },
  }
);

export function Button({
  className,
  variant,
  size,
  asChild = false,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot : "button";
  return (
    <Comp
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
}

export function Card({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "ui-card min-w-0 rounded-xl border border-border bg-surface",
        className
      )}
      {...props}
    />
  );
}

export function CardHeader({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "flex flex-col gap-1 border-b border-border p-3 sm:p-4",
        className
      )}
      {...props}
    />
  );
}

export function CardTitle({
  className,
  as: Heading = "h3",
  ...props
}: React.HTMLAttributes<HTMLHeadingElement> & { as?: "h2" | "h3" | "h4" }) {
  return (
    <Heading
      className={cn("min-w-0 text-sm font-semibold tracking-tight", className)}
      {...props}
    />
  );
}

export function CardContent({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("p-3 sm:p-4", className)} {...props} />;
}

export function Input({ className, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      className={cn(
        "ui-field flex h-9 w-full rounded-lg border border-border-2 bg-surface-2 px-3 text-base text-foreground placeholder:text-muted focus:border-primary focus:bg-surface aria-[invalid=true]:border-danger sm:text-sm",
        "transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-50",
        className
      )}
      {...props}
    />
  );
}

export function Label({
  className,
  ...props
}: React.LabelHTMLAttributes<HTMLLabelElement>) {
  return (
    <label
      className={cn("text-xs font-medium text-muted", className)}
      {...props}
    />
  );
}

export function Select({
  className,
  ...props
}: React.ComponentProps<"select">) {
  return (
    <select
      className={cn(
        "ui-field flex h-9 w-full rounded-lg border border-border-2 bg-surface-2 px-3 text-base text-foreground focus:border-primary focus:bg-surface sm:text-sm",
        "transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-50",
        className
      )}
      {...props}
    />
  );
}

const badgeVariants = cva(
  "inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-sans text-xs font-semibold tabular-nums leading-4",
  {
    variants: {
      tone: {
        default: "bg-surface-2 text-foreground",
        success: "bg-success/15 text-success",
        warning: "bg-warning/15 text-warning",
        danger: "bg-danger/15 text-danger",
        info: "bg-info/15 text-info",
        muted: "bg-surface-2 text-muted",
      },
    },
    defaultVariants: { tone: "default" },
  }
);

export type BadgeTone = NonNullable<VariantProps<typeof badgeVariants>["tone"]>;

export function Badge({
  className,
  tone = "default",
  ...props
}: React.HTMLAttributes<HTMLSpanElement> & VariantProps<typeof badgeVariants>) {
  return <span className={cn(badgeVariants({ tone }), className)} {...props} />;
}

/** An existing match may have no type until its metadata loads. */
export function MediaTypeBadge({ type }: { type?: string }) {
  if (!type) return null;
  switch (type) {
    case "NOVEL":
      return <Badge tone="muted">Light novel</Badge>;
    case "MANGA":
      return <Badge tone="muted">Manga</Badge>;
    case "COMIC":
      return <Badge tone="muted">Comic</Badge>;
    case "WEBTOON":
      return <Badge tone="muted">Webtoon</Badge>;
    default:
      return null;
  }
}

export function ProviderBadge({ id }: { id: string }) {
  const color = PROVIDER_COLORS[id] ?? "#888";
  // The provider hue tints the chip and its dot; the label is the hue mixed into
  // the theme foreground so it stays readable on its own tint in both themes
  // (raw provider yellow/green on a pale tint measured 1.6–2.3:1).
  return (
    <span
      className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium"
      style={{
        backgroundColor: `color-mix(in srgb, ${color} 16%, var(--surface))`,
        color: `color-mix(in srgb, ${color} 38%, var(--foreground))`,
      }}
    >
      <span
        className="h-1.5 w-1.5 rounded-full"
        style={{ backgroundColor: color }}
      />
      {PROVIDER_NAMES[id] ?? id}
    </span>
  );
}

const STATUS_TONE: Record<string, "success" | "muted" | "warning" | "danger"> =
  {
    matched: "success",
    unmatched: "muted",
    syncing: "warning",
    failed: "danger",
  };

export function StatusBadge({ status }: { status: string }) {
  const label = status.charAt(0).toUpperCase() + status.slice(1);
  return (
    <Badge tone={STATUS_TONE[status] ?? "default"}>
      {status === "syncing" && <Loader2 className="h-3 w-3 animate-spin" />}
      {label}
    </Badge>
  );
}

export function ProgressBar({
  value,
  max,
  className,
  active = false,
  label = "Progress",
}: {
  value: number;
  max: number;
  className?: string;
  active?: boolean;
  label?: string;
}) {
  const determinate = max > 0;
  const p = determinate
    ? Math.max(0, Math.min(100, Math.round((value / max) * 100)))
    : 0;
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={determinate ? max : undefined}
      aria-valuenow={
        determinate ? Math.max(0, Math.min(max, value)) : undefined
      }
      aria-valuetext={determinate ? `${p}%` : "In progress"}
      className={cn(
        "h-2 w-full min-w-0 overflow-hidden rounded-full bg-border/70",
        className
      )}
    >
      <div
        className={cn(
          "relative h-full origin-left rounded-full bg-primary",
          determinate
            ? "ui-progress-fill w-full"
            : "ui-progress-indeterminate w-1/3"
        )}
        style={determinate ? { transform: `scaleX(${p / 100})` } : undefined}
      >
        {active && p > 0 && p < 100 && (
          <div className="progress-stripes absolute inset-0" />
        )}
      </div>
    </div>
  );
}

export function Spinner({ className }: { className?: string }) {
  return (
    <Loader2 className={cn("h-4 w-4 animate-spin text-muted", className)} />
  );
}

/** A spinner with the sentence that says what is loading. */
export function Loading({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      role="status"
      className={cn("flex items-center gap-2 text-sm text-muted", className)}
    >
      <Spinner /> {children}
    </div>
  );
}

const NOTICE_LOOK = {
  success: {
    Icon: CheckCircle2,
    box: "border-success/30 bg-success/10",
    ink: "text-success",
  },
  warning: {
    Icon: AlertTriangle,
    box: "border-warning/40 bg-warning/10",
    ink: "text-warning",
  },
  danger: {
    Icon: XCircle,
    box: "border-danger/40 bg-danger/10",
    ink: "text-danger",
  },
} as const;

/** A bordered result or problem, in place next to what it is about. */
export function Notice({
  tone,
  title,
  children,
  action,
}: {
  tone: keyof typeof NOTICE_LOOK;
  title?: string;
  children?: React.ReactNode;
  action?: React.ReactNode;
}) {
  const { Icon, box, ink } = NOTICE_LOOK[tone];
  return (
    <div
      role={tone === "success" ? "status" : "alert"}
      className={cn(
        "flex min-w-0 flex-wrap items-center gap-2 rounded-lg border p-3 text-sm",
        box
      )}
    >
      <Icon
        aria-hidden="true"
        className={cn("mt-0.5 h-4 w-4 shrink-0 self-start", ink)}
      />
      <div className="min-w-0 grow basis-48 break-words">
        {title && <span className="block font-semibold">{title}</span>}{" "}
        {children}
      </div>
      {action}
    </div>
  );
}

/** Page numbers with ellipses: [1 … 4 5 6 … 42] style, capped to a sane width. */
function pageList(page: number, count: number): (number | "…")[] {
  if (count <= 7) return Array.from({ length: count }, (_, i) => i + 1);
  const pages: (number | "…")[] = [1];
  const lo = Math.max(2, page - 1);
  const hi = Math.min(count - 1, page + 1);
  if (lo > 2) pages.push("…");
  for (let p = lo; p <= hi; p++) pages.push(p);
  if (hi < count - 1) pages.push("…");
  pages.push(count);
  return pages;
}

/** Previous/next and numbered pages share one navigation control. */
export function Pager({
  page,
  count,
  onPageChange,
  onNextIntent,
}: {
  page: number;
  count: number;
  onPageChange: (p: number) => void;
  /** The pointer or focus reached Next: a chance to warm the next page. */
  onNextIntent?: () => void;
}) {
  const compact = useMediaQuery("(max-width: 639px)");
  if (count <= 1) return null;
  return (
    <nav
      aria-label="Pages"
      className="flex flex-wrap items-center justify-center gap-1"
    >
      <Button
        size="sm"
        variant="outline"
        className="min-w-11"
        disabled={page <= 1}
        onClick={() => onPageChange(page - 1)}
      >
        <ChevronLeft className="h-3.5 w-3.5" />
        <span className="max-[400px]:sr-only">Previous</span>
      </Button>
      {compact && count > 500 ? (
        <form
          key={page}
          aria-current="page"
          className="flex items-center gap-1 text-xs tabular-nums"
          onSubmit={(event) => {
            event.preventDefault();
            onPageChange(Number(new FormData(event.currentTarget).get("page")));
          }}
        >
          <label>
            Page{" "}
            <Input
              className="inline-block w-20 px-1 text-base"
              aria-label="Jump to page"
              type="number"
              name="page"
              defaultValue={page}
              min={1}
              max={count}
              required
            />
          </label>{" "}
          of {count}
          <Button size="sm" variant="outline" type="submit">
            Go
          </Button>
        </form>
      ) : compact ? (
        <Select
          aria-label="Jump to page"
          className="w-auto max-w-[44vw] px-2 text-sm tabular-nums"
          value={page}
          onChange={(event) => onPageChange(Number(event.target.value))}
        >
          {Array.from({ length: count }, (_, i) => (
            <option
              key={i}
              value={i + 1}
              aria-current={page === i + 1 ? "page" : undefined}
            >
              Page {i + 1} of {count}
            </option>
          ))}
        </Select>
      ) : (
        pageList(page, count).map((p, i, pages) =>
          p === "…" ? (
            // A gap is known by the page before it: at most one gap follows each.
            <span
              key={`gap-after-${pages[i - 1]}`}
              className="px-1 text-xs text-muted"
            >
              …
            </span>
          ) : (
            <Button
              key={p}
              size="sm"
              variant="outline"
              className={cn(
                "max-lg:min-w-11 pointer-coarse:min-w-11",
                p === page &&
                  "border-primary/40 bg-primary/10 text-primary-hover hover:bg-primary/15"
              )}
              onClick={() => onPageChange(p)}
              aria-current={p === page ? "page" : undefined}
            >
              {p}
            </Button>
          )
        )
      )}
      <Button
        size="sm"
        variant="outline"
        className="min-w-11"
        disabled={page >= count}
        onClick={() => onPageChange(page + 1)}
        onPointerEnter={onNextIntent}
        onFocus={onNextIntent}
      >
        <span className="max-[400px]:sr-only">Next</span>{" "}
        <ChevronRight className="h-3.5 w-3.5" />
      </Button>
    </nav>
  );
}

export function ErrorState({
  title = "Something went wrong",
  description,
  onRetry,
}: {
  title?: string;
  description?: string;
  onRetry?: () => void;
}) {
  return (
    <div
      role="alert"
      className="m-3 flex min-w-0 flex-wrap items-center gap-3 rounded-lg border border-danger/30 bg-danger/5 p-3"
    >
      <AlertTriangle aria-hidden className="size-5 shrink-0 text-danger" />
      <div className="min-w-0 flex-1 basis-44">
        <p className="text-sm font-medium">{title}</p>
        {description && (
          <p className="mt-1 break-words text-sm text-muted">{description}</p>
        )}
      </div>
      {onRetry && (
        <Button size="sm" variant="outline" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}

/** Arrow, Home and End keys choose another item of a group of buttons and focus it. */
function moveSelection<T>(
  event: React.KeyboardEvent<HTMLElement>,
  items: readonly { id: T }[],
  index: number,
  onChange: (id: T) => void,
  vertical = false
) {
  const { key } = event;
  const last = items.length - 1;
  let next: number;
  if (key === "Home") next = 0;
  else if (key === "End") next = last;
  else if (key === "ArrowRight" || (vertical && key === "ArrowDown"))
    next = (index + 1) % items.length;
  else if (key === "ArrowLeft" || (vertical && key === "ArrowUp"))
    next = (index + last) % items.length;
  else return;
  event.preventDefault();
  const buttons = event.currentTarget.parentElement?.querySelectorAll("button");
  onChange(items[next].id);
  requestAnimationFrame(() => buttons?.[next]?.focus());
}

function CountPill({
  count,
  tone,
  className,
}: {
  count: number;
  tone: string;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "rounded-full px-1.5 text-xs tabular-nums",
        tone,
        className
      )}
    >
      <span className="sr-only"> </span>
      {count}
    </span>
  );
}

export function SegmentedTabs<T extends string>({
  items,
  value,
  onChange,
  label,
  panelId,
  className,
  onItemIntent,
}: {
  items: readonly {
    id: T;
    label: string;
    dirty?: boolean;
    count?: number;
    alert?: boolean;
  }[];
  value: T;
  onChange: (id: T) => void;
  label: string;
  panelId: string;
  className?: string;
  /** The pointer or focus reached a tab: a chance to prefetch what it shows. */
  onItemIntent?: (id: T) => void;
}) {
  const { ref, indicatorRef, indicatorStyle } = useSelectionIndicator(
    value,
    items
  );
  return (
    <div
      ref={ref}
      role="tablist"
      aria-label={label}
      className={cn(
        "ui-tablist relative flex w-full max-w-full flex-nowrap overflow-x-auto overscroll-x-contain border-b border-border px-1 pt-1",
        className
      )}
    >
      <span
        ref={indicatorRef}
        aria-hidden="true"
        className="ui-tab-indicator pointer-events-none absolute bottom-0 left-0 h-0.5 rounded-full bg-primary"
        style={indicatorStyle}
      />
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="tab"
          aria-selected={value === item.id}
          id={`${panelId}-tab-${item.id}`}
          aria-controls={panelId}
          tabIndex={value === item.id ? 0 : -1}
          onClick={() => onChange(item.id)}
          onPointerEnter={onItemIntent && (() => onItemIntent(item.id))}
          onFocus={onItemIntent && (() => onItemIntent(item.id))}
          onKeyDown={(event) =>
            moveSelection(
              event,
              items,
              items.findIndex((candidate) => candidate.id === value),
              onChange
            )
          }
          className={cn(
            "ui-choice relative min-h-9 shrink-0 rounded-t-md border-b-2 border-transparent px-1 text-xs font-medium transition-colors duration-150 min-[380px]:px-1.5 min-[410px]:px-2 sm:px-3 sm:text-sm",
            value === item.id
              ? "text-primary"
              : "text-muted hover:bg-surface-2/60 hover:text-foreground"
          )}
        >
          {item.label}
          {item.count !== undefined && (
            <CountPill
              count={item.count}
              className="ml-1 sm:ml-1.5"
              tone={
                item.alert
                  ? "bg-danger/15 text-danger"
                  : value === item.id
                    ? "bg-primary/15 text-primary"
                    : "bg-surface-2 text-muted"
              }
            />
          )}
          {item.dirty && (
            <>
              <span
                aria-hidden="true"
                className="ml-1 inline-block h-1.5 w-1.5 rounded-full bg-primary align-middle"
              />
              <span className="sr-only">, unsaved changes</span>
            </>
          )}
        </button>
      ))}
    </div>
  );
}

/** Animate content changes without remounting forms or losing their drafts. */
export function TabPanel({
  value,
  tabOrder,
  className,
  ...props
}: React.ComponentPropsWithoutRef<"div"> & {
  value: string;
  tabOrder?: readonly string[];
}) {
  const ref = React.useRef<HTMLDivElement>(null);
  const previousValue = React.useRef(value);
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  React.useLayoutEffect(() => {
    const panel = ref.current;
    const previous = previousValue.current;
    previousValue.current = value;
    if (
      !panel ||
      typeof panel.animate !== "function" ||
      previous === value ||
      (reducedMotion && !tabOrder)
    )
      return undefined;
    const direction =
      tabOrder && tabOrder.indexOf(value) < tabOrder.indexOf(previous) ? -1 : 1;
    const frames = reducedMotion
      ? [{ opacity: 0.8 }, { opacity: 1 }]
      : tabOrder
        ? [
            { opacity: 0.65, transform: `translateX(${direction * 12}px)` },
            { opacity: 1, transform: "translateX(0)" },
          ]
        : [
            { opacity: 0, transform: "translateY(6px)" },
            { opacity: 1, transform: "translateY(0)" },
          ];
    const animation = panel.animate(frames, {
      duration: reducedMotion ? 80 : 130,
      easing: "cubic-bezier(0.16, 1, 0.3, 1)",
    });
    return () => {
      animation.cancel();
    };
  }, [value, tabOrder, reducedMotion]);
  return (
    <div
      ref={ref}
      className={cn("ui-tab-panel flex min-w-0 flex-col gap-4", className)}
      {...props}
    />
  );
}

/** Mutually exclusive choices share one appearance and keyboard behavior. */
export function SegmentedControl<T extends string | number>({
  items,
  value,
  onChange,
  label,
  className,
  itemClassName,
  onItemIntent,
}: {
  items: readonly {
    id: T;
    label: string;
    icon?: React.ReactNode;
    count?: number;
    alert?: boolean;
  }[];
  value: T | null;
  onChange: (id: T) => void;
  label: string;
  className?: string;
  itemClassName?: string;
  /** The pointer or focus reached a choice: a chance to prefetch what it shows. */
  onItemIntent?: (id: T) => void;
}) {
  const selectedIndex = items.findIndex((item) => item.id === value);
  const intent = usePrefetchIntent(onItemIntent);
  const { ref, indicatorRef, indicatorStyle } = useSelectionIndicator(
    value,
    items
  );
  return (
    <div
      ref={ref}
      role="radiogroup"
      aria-label={label}
      className={cn(
        "relative flex min-w-0 max-w-full items-center gap-1 overflow-x-auto overscroll-x-contain rounded-lg bg-surface-2 p-0.5",
        className
      )}
    >
      <span
        ref={indicatorRef}
        aria-hidden="true"
        className="ui-tab-indicator pointer-events-none absolute bottom-0.5 left-0 top-0.5 rounded-md bg-surface shadow-sm"
        style={indicatorStyle}
      />
      {items.map((item, index) => (
        <button
          key={item.id}
          type="button"
          role="radio"
          aria-checked={item.id === value}
          tabIndex={index === Math.max(0, selectedIndex) ? 0 : -1}
          onClick={() => onChange(item.id)}
          {...(onItemIntent && intent(item.id))}
          onKeyDown={(event) =>
            moveSelection(event, items, index, onChange, true)
          }
          className={cn(
            "ui-choice relative z-10 flex min-h-8 shrink-0 flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-md px-3 text-sm font-medium transition-colors duration-150",
            item.id === value
              ? "text-primary"
              : "text-muted hover:bg-surface/60 hover:text-foreground",
            itemClassName
          )}
        >
          {item.icon}
          {item.label}
          {item.count !== undefined && (
            <CountPill
              count={item.count}
              tone={
                item.alert
                  ? "bg-danger/15 text-danger"
                  : item.id === value
                    ? "bg-primary/15 text-primary"
                    : "bg-surface text-muted"
              }
            />
          )}
        </button>
      ))}
    </div>
  );
}

/** Native disclosure with a consistent, visible open/closed indicator. */
export function Disclosure({
  label,
  children,
  className,
  summaryClassName,
  lazy = false,
  inline = false,
  open,
  onToggle,
  ...props
}: React.ComponentPropsWithoutRef<"details"> & {
  label: React.ReactNode;
  summaryClassName?: string;
  /** Mount the content only once the disclosure is first opened, then keep it. */
  lazy?: boolean;
  /** A quiet row as wide as its label, with the arrow in front. */
  inline?: boolean;
}) {
  const [opened, setOpened] = React.useState(Boolean(open));
  return (
    <details
      className={cn(
        "group/disclosure min-w-0 open:[&>summary]:text-foreground open:[&>summary_svg]:text-primary",
        className
      )}
      {...props}
      open={open}
      onToggle={(event) => {
        if (lazy && event.currentTarget.open) setOpened(true);
        onToggle?.(event);
      }}
    >
      <summary
        className={cn(
          "flex min-h-9 cursor-pointer list-none items-center gap-2 rounded-md py-2 text-sm text-muted transition-colors duration-150 hover:text-foreground [&::-webkit-details-marker]:hidden",
          inline
            ? "w-fit max-w-full px-2 hover:bg-surface-2"
            : "justify-between px-3 font-medium",
          summaryClassName
        )}
      >
        {inline && (
          <ChevronRight
            className="h-4 w-4 shrink-0 transition-transform duration-150 group-open/disclosure:rotate-90"
            aria-hidden="true"
          />
        )}
        <span className="min-w-0 flex-1">{label}</span>
        {!inline && (
          <ChevronDown
            className="h-4 w-4 shrink-0 transition-transform duration-150 group-open/disclosure:rotate-180"
            aria-hidden="true"
          />
        )}
      </summary>
      {(!lazy || opened || open) && children}
    </details>
  );
}

/** How long an inline destructive confirmation stays open before reverting. */
export const INLINE_CONFIRM_MS = 6000;

/**
 * Destructive confirmation in place, where the action started: a danger-tinted
 * group that says what is kept, focuses the safe choice, reverts on Escape, and
 * reverts by itself after six seconds (the bottom bar shows the time left).
 */
export function InlineConfirm({
  label,
  children,
  keepLabel,
  confirmLabel,
  icon,
  pending = false,
  onKeep,
  onConfirm,
  className,
}: {
  label: string;
  children: React.ReactNode;
  keepLabel: string;
  confirmLabel: string;
  icon?: React.ReactNode;
  pending?: boolean;
  onKeep: () => void;
  onConfirm: () => void;
  className?: string;
}) {
  const keepRef = React.useRef<HTMLButtonElement>(null);
  const groupRef = React.useRef<HTMLDivElement>(null);
  const keep = React.useEffectEvent(() => onKeep());
  React.useEffect(() => {
    const trigger =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    keepRef.current?.focus({ preventScroll: true });
    const timer = window.setTimeout(() => keep(), INLINE_CONFIRM_MS);
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      keep();
    };
    window.addEventListener("keydown", onKey, true);
    const group = groupRef.current;
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onKey, true);
      // Hand keyboard focus back to the control that opened the confirmation.
      const active = document.activeElement;
      if (
        trigger?.isConnected &&
        (!active || active === document.body || group?.contains(active))
      )
        trigger.focus({ preventScroll: true });
    };
  }, []);
  return (
    <div
      ref={groupRef}
      role="group"
      aria-label={label}
      className={cn(
        "relative space-y-3 overflow-hidden rounded-lg border border-danger/35 bg-danger/5 p-3",
        className
      )}
    >
      <p className="text-sm">{children}</p>
      <div className="flex flex-wrap gap-2">
        <Button ref={keepRef} variant="outline" size="sm" onClick={onKeep}>
          {keepLabel}
        </Button>
        <Button
          variant="danger"
          size="sm"
          disabled={pending}
          onClick={onConfirm}
        >
          {pending ? <Spinner /> : icon} {confirmLabel}
        </Button>
      </div>
      <span
        aria-hidden="true"
        className="confirm-countdown absolute bottom-0 left-0 h-0.5 w-full bg-danger/70"
      />
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  compact = false,
}: {
  icon?: React.ReactNode;
  title: string;
  description?: React.ReactNode;
  action?: React.ReactNode;
  compact?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex min-w-0 animate-fade-in flex-col items-center justify-center gap-1.5 px-4 text-center",
        compact ? "py-5" : "py-10 sm:py-14"
      )}
    >
      {icon && (
        <div
          aria-hidden="true"
          className="mb-2 flex size-11 items-center justify-center rounded-full bg-primary/10 text-primary [&>svg]:size-6"
        >
          {icon}
        </div>
      )}
      <p
        className={cn(
          "font-heading font-semibold tracking-tight text-balance",
          compact ? "text-sm" : "text-base"
        )}
      >
        {title}
      </p>
      {description && (
        <p className="max-w-sm text-pretty break-words text-sm text-muted">
          {description}
        </p>
      )}
      {action && (
        <div className="mt-2 flex flex-wrap justify-center gap-2">{action}</div>
      )}
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cn("skeleton", className)} />;
}

/** Standard page heading: icon chip, title, and an optional right-side action slot. */
export function PageHeader({
  icon,
  title,
  children,
}: {
  icon?: React.ReactNode;
  title: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col items-start justify-between gap-x-3 gap-y-1 sm:flex-row sm:flex-wrap sm:items-center">
      <div className="flex min-w-0 items-center gap-3">
        {icon && (
          <div
            aria-hidden="true"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary"
          >
            {icon}
          </div>
        )}
        <h1 className="min-w-0 text-2xl font-semibold tracking-tight text-balance">
          {title}
        </h1>
      </div>
      {children ? (
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
          {children}
        </div>
      ) : null}
    </div>
  );
}
