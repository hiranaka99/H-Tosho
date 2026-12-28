import { Kbd } from "./components/kbd";
import { mainRoutes } from "./lib/routes";
import { onceVisible } from "./lib/onceVisible";
import * as React from "react";
import {
  Link,
  NavLink,
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
  type Location,
} from "react-router";
import {
  House,
  Search,
  Library,
  Settings as SettingsIcon,
  ListChecks,
  Compass,
  Menu,
  X,
  LogOut,
  Monitor,
  Sun,
  Moon,
  ArrowUpCircle,
} from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { kavitaStatus, lowConfidenceCount } from "./lib/api/libraries";
import {
  loadDownloader,
  loadHome,
  loadJobs,
  loadLibraries,
  loadSettings,
  prefetchRoute,
  scheduleIdleRoutePrefetch,
} from "./lib/routeChunks";
import { APP_VERSION } from "./lib/appVersion";
import { QUERY_STALE_TIME, queryKeys } from "./lib/queryKeys";
import { lazyPart, lazyDialog } from "./lib/lazyPart";
// Route-level code splitting: each page (and the modals only it imports) loads
// on first navigation instead of one upfront bundle.
// main.tsx preloads the current route's chunk through the same loaders.
const Libraries = lazyPart(() =>
  loadLibraries().then((m) => ({ default: m.Libraries }))
);
const Home = lazyPart(() => loadHome().then((m) => ({ default: m.Home })));
const Downloader = lazyPart(() =>
  loadDownloader().then((m) => ({ default: m.Downloader }))
);
const Jobs = lazyPart(() => loadJobs().then((m) => ({ default: m.Jobs })));
const Settings = lazyPart(() =>
  loadSettings().then((m) => ({ default: m.Settings }))
);
import { PageErrorBoundary } from "./components/PageErrorBoundary";
import { SidebarStatus } from "./components/SidebarStatus";
import { Button } from "./components/ui";
import { cn } from "./lib/utils";
import { useAuth } from "./lib/AuthContext";
import { useTheme } from "./lib/theme";
import { useMediaQuery } from "./lib/useMediaQuery";
import { recommendationQuery } from "./lib/recommendationQuery";
import { REVIEW_THRESHOLD } from "../../server/src/contracts/metadata";

const DESKTOP_BREAKPOINT = "(min-width: 1024px)";

/** Defer secondary chrome queries briefly so landing page data claims sockets first. */
function useDeferredStartup(delayMs = 150): boolean {
  const [ready, setReady] = React.useState(false);
  React.useEffect(() => {
    const timer = window.setTimeout(() => setReady(true), delayMs);
    return () => window.clearTimeout(timer);
  }, [delayMs]);
  return ready;
}

/**
 * Owns the single startup recommendation fetch without re-rendering App on settle.
 * `enabled` never goes back to false, so failed initial loads never auto-retry.
 */
function RecommendationLoader({ enabled }: { enabled: boolean }) {
  useQuery({ ...recommendationQuery, enabled });
  return null;
}

function LowConfidenceBadge({ enabled }: { enabled: boolean }) {
  const qc = useQueryClient();
  const { data } = useQuery({
    queryKey: queryKeys.lowConfidence(),
    queryFn: lowConfidenceCount,
    enabled,
    staleTime: QUERY_STALE_TIME.SIDEBAR_POLL,
    refetchInterval: 60_000,
  });
  if (!data || data.count === 0) return null;
  const warm = () => prefetchRoute("/libraries/review", qc);
  return (
    <Link
      to="/libraries/review"
      onPointerEnter={warm}
      onFocus={warm}
      className="absolute right-1 top-0 flex h-9 min-w-9 items-center justify-center rounded-md"
      aria-label={`Review queue · ${data.count}`}
      title={`Review matches below ${Math.round(REVIEW_THRESHOLD * 100)}% confidence`}
    >
      <span className="rounded-full bg-warning/15 px-1.5 py-0.5 text-xs font-semibold tabular-nums text-foreground">
        {data.count}
      </span>
    </Link>
  );
}

function UpdateIndicator() {
  // Load the update contract well after the landing queries.
  const enabled = useDeferredStartup(1500);
  const qc = useQueryClient();
  const { data } = useQuery({
    queryKey: ["app-update-status"],
    queryFn: async ({ signal }) => {
      const { appUpdateStatus } = await import("./lib/api/appUpdates");
      return appUpdateStatus({ signal });
    },
    enabled,
    staleTime: QUERY_STALE_TIME.CONFIG,
    refetchInterval: 6 * 3_600_000,
    retry: false,
  });
  if (!data?.updateAvailable || !data.latestRelease) return null;
  const target = "/settings?tab=account#app-updates";
  const warm = () => prefetchRoute(target, qc);
  return (
    <Link
      to={target}
      onPointerEnter={warm}
      onFocus={warm}
      className="flex items-center gap-2 border-t border-border px-4 py-2.5 text-xs font-medium text-primary transition-colors hover:bg-surface-2"
      title={`Update H-Tosho to v${data.latestRelease.version}`}
    >
      <ArrowUpCircle aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
      <span className="min-w-0 flex-1 truncate">
        Update available · v{data.latestRelease.version}
      </span>
    </Link>
  );
}

/** Always-visible Kavita connection state — polled so a dead server is obvious from any page. */
function KavitaIndicator({ enabled }: { enabled: boolean }) {
  const { data } = useQuery({
    queryKey: queryKeys.kavitaStatus(),
    queryFn: kavitaStatus,
    enabled,
    staleTime: QUERY_STALE_TIME.SIDEBAR_POLL,
    refetchInterval: 60_000,
  });
  if (!data) return null;
  const state = !data.configured ? "off" : data.error ? "error" : "ok";
  const label =
    state === "ok"
      ? data.version
        ? `Kavita ${data.version}`
        : "Kavita connected"
      : state === "error"
        ? "Kavita unreachable"
        : "Kavita not configured";
  return (
    <div
      className="flex items-center gap-2 border-t border-border px-4 py-2.5"
      title={state === "error" ? (data.error ?? undefined) : label}
    >
      <span
        className={cn(
          "h-1.5 w-1.5 shrink-0 rounded-full",
          state === "ok"
            ? "bg-success"
            : state === "error"
              ? "animate-pulse-soft bg-danger"
              : "bg-muted/50"
        )}
      />
      <span className="min-w-0 flex-1 truncate text-xs text-muted">
        {label}
      </span>
    </div>
  );
}

/** Layout-matched placeholder shown only while a lazy route chunk downloads. */
function PageSkeleton() {
  return (
    <div aria-hidden="true" className="flex flex-col gap-5">
      <div className="flex flex-col gap-2">
        <div className="skeleton h-7 w-44" />
        <div className="skeleton h-4 w-72 max-w-full" />
      </div>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <div className="skeleton h-32 w-full" />
        <div className="skeleton h-32 w-full" />
        <div className="skeleton hidden h-32 w-full lg:block" />
      </div>
    </div>
  );
}

/** Brand mark + wordmark, shared by the mobile header and the desktop sidebar. */
function Brand() {
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <img
        src="/h-tosho-icon.webp?v=4e877074"
        alt=""
        aria-hidden="true"
        width={32}
        height={32}
        decoding="async"
        className="h-8 w-8 shrink-0 rounded-lg object-contain"
      />
      <div className="min-w-0">
        <div className="truncate font-heading text-base font-semibold leading-tight tracking-tight">
          H-Tosho
        </div>
        {APP_VERSION && (
          <div className="text-xs leading-tight text-muted">v{APP_VERSION}</div>
        )}
      </div>
    </div>
  );
}

/** Cycles system → light → dark; the choice persists across sessions. */
function ThemeToggle() {
  const { theme, cycle } = useTheme();
  const Icon = theme === "light" ? Sun : theme === "dark" ? Moon : Monitor;
  const label =
    theme === "system" ? "System" : theme === "light" ? "Light" : "Dark";
  return (
    <Button
      size="icon"
      variant="ghost"
      onClick={cycle}
      aria-label={`Theme: ${label}. Switch to next theme.`}
      title={`Theme: ${label}`}
      className="shrink-0"
    >
      <Icon className="h-4 w-4" />
    </Button>
  );
}

const icons = {
  Home: House,
  Libraries: Library,
  Discover: Compass,
  Tasks: ListChecks,
  Settings: SettingsIcon,
};
const NAV = mainRoutes.map((route) => ({ ...route, icon: icons[route.label] }));
const QuickJump = lazyDialog(
  () => import("./components/QuickJump"),
  ({ close }) =>
    () =>
      close()
);

function useQuickJump(
  location: Location,
  navOpen: boolean,
  galleries: boolean
) {
  const navigate = useNavigate();
  const [key, setKey] = React.useState<string | null>(null);
  const open = key === location.key;
  if (key !== null && !open) setKey(null);
  // Keep Escape responsive during the import, without committing a blank fallback.
  const ready = React.useDeferredValue(open);
  const opener = React.useRef<HTMLElement | null>(null);
  const target = React.useRef<string | undefined>(undefined);
  function close(to?: string) {
    target.current = to;
    setKey(null);
  }
  function show() {
    if (
      navOpen ||
      open ||
      document.querySelector(
        '[role="dialog"],[role="alertdialog"],dialog[open],[role="menu"],[data-popover],[aria-haspopup="menu"][aria-expanded="true"],[data-library-tools]'
      )
    )
      return false;
    opener.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    setKey(location.key);
    return true;
  }
  const onKey = React.useEffectEvent((event: KeyboardEvent) => {
    if (
      open &&
      event.key === "Escape" &&
      !document.querySelector('[role="dialog"],dialog[open]')
    ) {
      event.preventDefault();
      close();
      return;
    }
    if (
      event.defaultPrevented ||
      event.repeat ||
      event.isComposing ||
      event.altKey ||
      event.shiftKey ||
      !(event.ctrlKey || event.metaKey) ||
      event.key.toLowerCase() !== "k" ||
      navOpen ||
      open
    )
      return;
    if (
      event.target instanceof Element &&
      event.target.closest(
        'input,textarea,select,[contenteditable],[role="textbox"],[role="combobox"]'
      )
    )
      return;
    if (show()) event.preventDefault();
  });
  React.useEffect(() => {
    const handle = (event: KeyboardEvent) => onKey(event);
    window.addEventListener("keydown", handle);
    return () => window.removeEventListener("keydown", handle);
  }, []);
  React.useEffect(() => {
    if (open) return;
    if (key !== null) return;
    const to = target.current;
    target.current = undefined;
    if (to) {
      if (document.activeElement === document.body)
        opener.current?.focus({ preventScroll: true });
      void navigate(to, { state: "quick-jump" });
    }
  }, [key, open, navigate]);
  React.useEffect(() => {
    if (location.state !== "quick-jump" || location.hash) return undefined;
    return onceVisible(
      () => document.querySelector<HTMLElement>("main h1"),
      (heading) => {
        if (document.querySelector('[role="dialog"]')) return;
        heading.tabIndex = -1;
        heading.focus({ preventScroll: true });
      }
    );
  }, [location]);
  const mac = /Mac|iPhone|iPad/i.test(navigator.platform);
  return {
    button: (mobile: boolean) => (
      <Button
        aria-label="Quick jump"
        aria-keyshortcuts={mac ? "Meta+K" : "Control+K"}
        tabIndex={navOpen ? -1 : 0}
        variant={mobile ? "ghost" : "outline"}
        size={mobile ? "icon" : "sm"}
        className={
          mobile
            ? "shrink-0"
            : "mx-3 mt-4 shrink-0 justify-start gap-2.5 px-3 text-sm text-muted hover:text-foreground"
        }
        onClick={show}
      >
        <Search aria-hidden className="size-4" />
        {!mobile && (
          <>
            <span className="flex-1 text-left">Quick jump</span>
            <Kbd>{mac ? "⌘K" : "Ctrl+K"}</Kbd>
          </>
        )}
      </Button>
    ),
    dialog: (
      <React.Suspense fallback={null}>
        {open && ready && <QuickJump galleries={galleries} close={close} />}
      </React.Suspense>
    ),
  };
}

/** Mount-time style only; later positions are written to the node directly. */
const NAV_INDICATOR_INITIAL: React.CSSProperties = {
  height: 0,
  transform: "translateY(0px)",
  opacity: 0,
};

interface AppSidebarProps {
  jump: React.ReactNode;
  pathname: string;
  isDesktop: boolean;
  navOpen: boolean;
  startupReady: boolean;
  username: string | null;
  logout: () => Promise<void>;
  sidebarRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  onNavKeyDown: (event: React.KeyboardEvent<HTMLElement>) => void;
}

const AppSidebar = React.memo(function AppSidebar({
  jump,
  pathname,
  isDesktop,
  navOpen,
  startupReady,
  username,
  logout,
  sidebarRef,
  onClose,
  onNavKeyDown,
}: AppSidebarProps) {
  const qc = useQueryClient();
  const galleries = useAuth().doujinFeatures === "on";
  const navigationRef = React.useRef<HTMLElement>(null);
  const navIndicatorRef = React.useRef<HTMLSpanElement>(null);

  // Measure via offsetParent instead of getBoundingClientRect to avoid
  // extra viewport-relative layout work; moving it never re-renders App.
  const measureNavIndicator = React.useCallback(() => {
    const nav = navigationRef.current,
      indicator = navIndicatorRef.current;
    if (!nav || !indicator) return;
    const active = nav.querySelector<HTMLElement>('a[aria-current="page"]');
    let top = 0;
    let el: HTMLElement | null = active;
    while (el && el !== nav) {
      top += el.offsetTop;
      el = el.offsetParent instanceof HTMLElement ? el.offsetParent : null;
    }
    const height = active ? active.offsetHeight : 0;
    indicator.style.height = `${height}px`;
    indicator.style.transform = `translateY(${top}px)`;
    indicator.style.opacity = height ? "1" : "0";
  }, []);

  React.useLayoutEffect(() => {
    const nav = navigationRef.current;
    if (!nav) return undefined;
    const observer = new ResizeObserver(measureNavIndicator);
    observer.observe(nav);
    nav.querySelectorAll("a").forEach((link) => observer.observe(link));
    return () => observer.disconnect();
  }, [measureNavIndicator, galleries]);

  React.useLayoutEffect(measureNavIndicator, [
    pathname,
    galleries,
    isDesktop,
    measureNavIndicator,
  ]);

  return (
    <aside
      ref={sidebarRef}
      id="app-navigation"
      role={navOpen ? "dialog" : undefined}
      aria-modal={navOpen ? true : undefined}
      aria-label="Navigation"
      onKeyDown={onNavKeyDown}
      onTransitionEnd={(event) => {
        // With reduced motion the links can still be hidden when the drawer
        // opens, which drops the focus. Recover once it has finished opening.
        if (
          event.target !== event.currentTarget ||
          !navOpen ||
          event.currentTarget.contains(document.activeElement)
        )
          return;
        event.currentTarget
          .querySelector<HTMLElement>('a[aria-current="page"]')
          ?.focus();
      }}
      className={cn(
        "app-nav-drawer fixed inset-y-0 left-0 z-40 flex w-[min(17rem,calc(100vw-3rem))] shrink-0 flex-col overflow-y-auto overscroll-contain border-r border-border bg-sidebar pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] lg:static lg:inset-auto lg:w-60 lg:py-0",
        navOpen && "app-nav-open"
      )}
    >
      <div className="flex h-14 shrink-0 items-center justify-between border-b border-border pl-4 pr-2 lg:h-16">
        {isDesktop ? (
          <Brand />
        ) : (
          <span className="font-heading text-base font-semibold tracking-tight">
            Navigation
          </span>
        )}
        <Button
          className="lg:hidden"
          size="icon"
          variant="ghost"
          aria-label="Close navigation"
          onClick={onClose}
        >
          <X className="h-5 w-5" />
        </Button>
      </div>
      {isDesktop && jump}
      <nav
        ref={navigationRef}
        aria-label="Primary navigation"
        className="relative isolate flex flex-1 flex-col gap-1 p-3"
      >
        <span
          ref={navIndicatorRef}
          aria-hidden="true"
          className="app-nav-indicator pointer-events-none absolute inset-x-3 top-0 rounded-lg bg-primary/10"
          style={NAV_INDICATOR_INITIAL}
        />
        {NAV.map((item) => {
          if (!galleries && item.to === "/downloader") return null;
          const warm = () => prefetchRoute(item.to, qc);
          return (
            <div key={item.to} className="relative z-10">
              <NavLink
                to={item.to}
                end={item.to === "/"}
                onClick={onClose}
                onPointerEnter={warm}
                onFocus={warm}
                className={({ isActive }) =>
                  cn(
                    "app-nav-link ui-choice group flex h-9 items-center gap-2.5 rounded-lg px-3 pr-11 text-sm transition-colors duration-150",
                    isActive
                      ? "font-semibold text-primary"
                      : "text-muted hover:bg-surface-2/70 hover:text-foreground"
                  )
                }
              >
                {({ isActive }) => (
                  <>
                    <item.icon
                      className={cn(
                        "app-nav-icon h-4 w-4 shrink-0",
                        isActive
                          ? "text-primary"
                          : "text-muted group-hover:text-foreground"
                      )}
                    />
                    <span className="min-w-0 flex-1 truncate">
                      {item.label}
                    </span>
                  </>
                )}
              </NavLink>
              {item.to === "/libraries" && (
                <LowConfidenceBadge enabled={startupReady} />
              )}
            </div>
          );
        })}
      </nav>
      <div className="flex shrink-0 items-center gap-1 border-t border-border pl-4 pr-3 py-2">
        <span
          className="min-w-0 flex-1 truncate text-sm font-medium"
          title={username ?? undefined}
        >
          {username}
        </span>
        <ThemeToggle />
        <Button
          size="icon"
          variant="ghost"
          onClick={() => void logout()}
          aria-label="Sign out"
          title="Sign out"
          className="shrink-0"
        >
          <LogOut className="h-4 w-4" />
        </Button>
      </div>
      <UpdateIndicator />
      <KavitaIndicator enabled={startupReady} />
      <SidebarStatus showDownloads={galleries} live={isDesktop || navOpen} />
    </aside>
  );
});

// A returning page can still be loading. Retry a clamped position as its
// content grows, unless the user or the page has already moved elsewhere.
function restoreScroll(main: HTMLElement, top: number) {
  const restore = () => {
    main.scrollTo({ top, behavior: "instant" });
    return main.scrollTop;
  };
  let applied = restore();
  const content = main.firstElementChild;
  if (applied >= top || !content) return undefined;
  const observer = new ResizeObserver(() => {
    if (main.scrollTop !== applied) {
      observer.disconnect();
      return;
    }
    applied = restore();
    if (applied >= top) observer.disconnect();
  });
  observer.observe(content);
  return () => observer.disconnect();
}

type PageScrollProps = {
  main: React.RefObject<HTMLElement | null>;
  location: Location;
};

class PageScroll extends React.Component<PageScrollProps> {
  private positions = new Map<string, number>();
  private cancelRestore?: () => void;

  // Read before React replaces the old page and the browser clamps its
  // offset. The last scroll event may not have fired yet.
  getSnapshotBeforeUpdate(previous: PageScrollProps) {
    if (previous.location.pathname === this.props.location.pathname)
      return null;
    return this.props.main.current?.scrollTop ?? null;
  }

  componentDidUpdate(
    previous: PageScrollProps,
    _state: unknown,
    top: number | null
  ) {
    const { main, location } = this.props;
    if (previous.location.key !== location.key) this.cancelRestore?.();
    if (top === null || !main.current) return;
    this.positions.set(previous.location.key, top);
    // Only Back and Forward revisit a history key.
    this.cancelRestore = restoreScroll(
      main.current,
      this.positions.get(location.key) ?? 0
    );
  }

  componentWillUnmount() {
    this.cancelRestore?.();
  }

  render() {
    return null;
  }
}

export default function App() {
  const location = useLocation();
  const { username, logout, doujinFeatures } = useAuth();
  const galleries = doujinFeatures === "on";
  const startupReady = useDeferredStartup(150);

  React.useEffect(() => scheduleIdleRoutePrefetch(), []);

  // Store the route key that opened the mobile drawer; only watch for exit
  // transitions while open so navigating Back never reopens it.
  const [openRouteKey, setOpenRouteKey] = React.useState<string | null>(null);
  const isDesktop = useMediaQuery(DESKTOP_BREAKPOINT);
  const navOpen = !isDesktop && openRouteKey === location.key;
  const jump = useQuickJump(location, navOpen, galleries);

  React.useEffect(() => {
    if (!openRouteKey) return undefined;
    if (isDesktop || openRouteKey !== location.key) {
      const frame = requestAnimationFrame(() => setOpenRouteKey(null));
      return () => cancelAnimationFrame(frame);
    }
    const onPopState = () => setOpenRouteKey(null);
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [openRouteKey, location.key, isDesktop]);

  const closeNav = React.useCallback(() => setOpenRouteKey(null), []);
  const toggleNav = () => setOpenRouteKey(navOpen ? null : location.key);

  const sidebarRef = React.useRef<HTMLElement>(null);
  const mainRef = React.useRef<HTMLElement>(null);
  const navToggleRef = React.useRef<HTMLButtonElement>(null);

  React.useLayoutEffect(() => {
    if (sidebarRef.current) sidebarRef.current.inert = !isDesktop && !navOpen;
    if (mainRef.current) mainRef.current.inert = navOpen;
    if (!navOpen) return undefined;
    // Focus after the drawer's visible styles have committed, including the
    // reduced-motion fade. Focusing a still-hidden link can silently fail.
    const trigger = navToggleRef.current;
    const focusFrame = requestAnimationFrame(() => {
      const nav = sidebarRef.current;
      (
        nav?.querySelector<HTMLElement>('a[aria-current="page"]') ??
        nav?.querySelector<HTMLElement>("nav a")
      )?.focus();
    });
    return () => {
      cancelAnimationFrame(focusFrame);
      // Restore focus after the header has committed its accessible state.
      requestAnimationFrame(() => {
        if (
          trigger?.getClientRects().length &&
          trigger.getAttribute("aria-expanded") === "false"
        )
          trigger.focus();
      });
    };
  }, [navOpen, isDesktop]);

  const onNavKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLElement>) => {
      if (!navOpen) return;
      if (event.key === "Escape") {
        event.preventDefault();
        setOpenRouteKey(null);
      } else if (event.key === "Tab") {
        const controls = Array.from(
          sidebarRef.current?.querySelectorAll<HTMLElement>(
            'a[href], button:not([disabled]), [tabindex="0"]'
          ) ?? []
        ).filter((el) => el.getClientRects().length > 0);
        const first = controls[0];
        const last = controls[controls.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last?.focus();
        }
        if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first?.focus();
        }
      }
    },
    [navOpen]
  );

  return (
    <div className="flex min-h-0 h-full flex-col overflow-hidden lg:flex-row">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-lg focus:border focus:border-border-2 focus:bg-surface focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-primary focus:shadow-lg"
      >
        Skip to content
      </a>
      {galleries && (
        <RecommendationLoader
          enabled={startupReady || location.pathname === "/downloader"}
        />
      )}
      <header
        aria-hidden={navOpen ? true : undefined}
        className="flex min-h-[calc(3.5rem+env(safe-area-inset-top))] shrink-0 items-center justify-between gap-2 border-b border-border bg-sidebar px-3 pt-[env(safe-area-inset-top)] sm:px-4 lg:hidden"
      >
        <Button
          ref={navToggleRef}
          size="icon"
          variant="ghost"
          className="shrink-0"
          aria-label={navOpen ? "Close navigation" : "Open navigation"}
          aria-expanded={navOpen}
          aria-controls="app-navigation"
          tabIndex={navOpen ? -1 : 0}
          onClick={toggleNav}
        >
          {navOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
        </Button>
        {!isDesktop && (
          <>
            <Brand />
            {jump.button(true)}
          </>
        )}
      </header>
      <div
        aria-hidden="true"
        data-state={navOpen ? "open" : "closed"}
        className="app-nav-scrim fixed inset-0 z-30 bg-black/40 lg:hidden"
        onClick={closeNav}
      />
      {jump.dialog}
      <AppSidebar
        jump={isDesktop ? jump.button(false) : null}
        pathname={location.pathname}
        isDesktop={isDesktop}
        navOpen={navOpen}
        startupReady={startupReady}
        username={username}
        logout={logout}
        sidebarRef={sidebarRef}
        onClose={closeNav}
        onNavKeyDown={onNavKeyDown}
      />
      <main
        ref={mainRef}
        id="main-content"
        tabIndex={-1}
        className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain"
      >
        <PageScroll main={mainRef} location={location} />
        {/* Padding lives on an inner wrapper, not on the scroll container itself: sticky
            page elements (tab bars) pin flush to the scrollport edge this way. */}
        <div className="p-3 sm:p-5 lg:p-8">
          <PageErrorBoundary resetKey={location.pathname}>
            <React.Suspense fallback={<PageSkeleton />}>
              <Routes>
                <Route
                  path="/"
                  element={<Home startupReady={startupReady} />}
                />
                <Route path="/libraries" element={<Libraries key="shelf" />} />
                <Route
                  path="/libraries/review"
                  element={<Libraries key="review" review />}
                />
                <Route
                  path="/libraries/:libraryId"
                  element={<Libraries key="shelf" />}
                />
                <Route
                  path="/downloader"
                  element={
                    galleries ? (
                      <Downloader />
                    ) : (
                      <section className="flex max-w-lg flex-col items-start gap-3">
                        <h1 className="text-xl font-semibold tracking-tight">
                          Doujinshi features are off
                        </h1>
                        <p className="text-sm text-muted">
                          Turn them on in Settings to use Discover and view your
                          saved galleries.
                        </p>
                        <Button asChild>
                          <Link to="/settings?tab=sources#doujin-features">
                            Open doujinshi settings
                          </Link>
                        </Button>
                      </section>
                    )
                  }
                />
                <Route path="/jobs" element={<Jobs />} />
                <Route path="/settings" element={<Settings />} />
                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
            </React.Suspense>
          </PageErrorBoundary>
        </div>
      </main>
    </div>
  );
}
