import * as Accordion from "@radix-ui/react-accordion";

import { Item } from "../components/item";
import { Field } from "../components/field";
import { InputGroup } from "../components/input-group";
import { Kbd } from "../components/kbd";
import * as React from "react";
import { usePendingSet } from "../lib/usePendingSet";
import { useLocation, useSearchParams } from "react-router";
import {
  useQuery,
  useMutation,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import {
  GripVertical,
  ChevronDown as ExpandSection,
  Plug,
  FolderTree,
  Languages,
  ListOrdered,
  SlidersHorizontal,
  Bell,
  Timer,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Loader2,
  Download,
  X,
  Plus,
  ArrowUp,
  ArrowDown,
  LockKeyhole,
  Monitor,
  Moon,
  Sun,
  Palette,
  KeyRound,
  Key,
  RotateCcw,
  Save,
  ChartNoAxesColumn,
} from "lucide-react";
import { changeCredentials } from "../lib/api/auth";
import { ApiError } from "../lib/api/core";
import type { EhentaiSite } from "../lib/api/doujin";
import {
  removeEhentaiAccount,
  saveEhentaiAccount,
  testEhentaiAccount,
  type EhentaiAccountView,
  type EhentaiSessionInput,
  type EhentaiSiteAccess,
} from "../lib/api/ehentai";
import { refreshMatchedSeries } from "../lib/api/home";
import {
  kavitaStatus,
  libraries,
  restoreConnection,
  saveConnection,
  testConnection,
  type KavitaConnection,
  type KavitaStatus,
} from "../lib/api/libraries";
import {
  downloaderSettings,
  getLibraryPathMappings,
  providers as fetchProviders,
  saveDownloaderSettings,
  saveLibraryPathMappings,
  saveMatchRefreshInterval,
  saveTitleLanguage,
  saveNotifications,
  savePollInterval,
  savePriorities,
  saveProvider,
  saveUsageData,
  settings as fetchSettings,
  testNotifications,
  testProvider,
  type DownloaderSettings,
  type LibraryPathMapping,
  type ProviderInfo,
  type Settings as SettingsType,
} from "../lib/api/settings";
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  Label,
  Select,
  Badge,
  PageHeader,
  ErrorState,
  SegmentedControl,
  TabPanel,
  Disclosure,
  Notice,
  Skeleton,
} from "../components/ui";
import { Switch } from "../components/switch";
import { ConfirmDialog } from "../components/dialog";
import { SameServerDialog } from "../components/SameServerDialog";
import { QUERY_STALE_TIME, queryKeys } from "../lib/queryKeys";
import { lazyPart } from "../lib/lazyPart";
const AppUpdatesCard = React.memo(
  lazyPart(() =>
    import("../components/AppUpdatesCard").then((m) => ({
      default: m.AppUpdatesCard,
    }))
  )
);
import { cn, timeAgo, errorMessage, PROVIDER_COLORS } from "../lib/utils";
import { toast, notifyError } from "../lib/toast";
import { applyKavitaConnectionSave } from "../lib/kavitaConnectionSave";
import { useDepsChanged } from "../lib/useDepsChanged";
import { useEhentaiAccount } from "../lib/useEhentaiAccount";
import { useAuth } from "../lib/AuthContext";
import { NavigationGuard } from "../lib/NavigationGuard";
import { useTheme, type Theme } from "../lib/theme";
import {
  DraftFeedback,
  SaveAllError,
  useSettingsDraft,
  useSettingsNavigation,
  joinLabels,
} from "../lib/SettingsDrafts";
import { SettingsTabs, useVisitedTabs } from "../components/SettingsTabs";
import { onceVisible } from "../lib/onceVisible";
import { isEhentaiSite } from "../../../server/src/contracts/doujin";
import { TitleLanguageOptions } from "../components/TitleLanguageOptions";
import {
  isTitleLanguage,
  type TitleLanguage,
} from "../../../server/src/contracts/titleLanguage";
import { distinctNames } from "../../../server/src/contracts/metadata";
import { kavitaConnectionKey } from "../../../server/src/kavita/connectionKey";
import { remoteRootKey } from "../../../server/src/contracts/remoteRoots";

type Notif = SettingsType["notifications"];

interface AccountDraft {
  currentPassword: string;
  username: string;
  password: string;
  confirmPassword: string;
}

interface EhDraft {
  site: EhentaiSite;
  memberId: string;
  passHash: string;
  igneous: string;
  revision: number;
}

// The value type of each settings section's draft, by its id.
declare module "../lib/SettingsDrafts" {
  interface SettingsDraftValues {
    account: AccountDraft;
    connection: KavitaConnection;
    "library-folders": LibraryPathMapping[];
    "match-refresh": string;
    poll: string;
    priorities: string[];
    "title-language": TitleLanguage;
    [provider: `provider:${string}`]: Record<string, string>;
    downloader: DownloadDraft | null;
    "nhentai-api-key": string;
    "ehentai-account": EhDraft;
    notifications: Notif;
  }
}
const DEFAULT_NOTIFICATION_DRAFT: Notif = {
  discord: { enabled: false, webhookUrl: "" },
  revision: 0,
  destinationIdentity: "",
};
const SETTINGS_TABS = [
  { id: "kavita", label: "Kavita" },
  { id: "sources", label: "Sources" },
  { id: "downloads", label: "Downloads" },
  { id: "notifications", label: "Notifications" },
  { id: "account", label: "Account" },
] as const;
type SettingsTab = (typeof SETTINGS_TABS)[number]["id"];
const SETTINGS_TAB_ORDER = SETTINGS_TABS.map((tab) => tab.id);
/** Where each draft lives, for the tab dots and for jumping to a field that needs fixing. */
function draftLocation(id: string): { tab: SettingsTab; section: string } {
  if (id === "connection")
    return { tab: "kavita", section: "kavita-connection" };
  if (id === "library-folders")
    return { tab: "kavita", section: "library-folders" };
  if (id === "poll" || id === "match-refresh")
    return { tab: "kavita", section: "auto-scan" };
  if (id === "priorities" || id.startsWith("provider:"))
    return { tab: "sources", section: "metadata-providers" };
  if (id === "title-language")
    return { tab: "sources", section: "title-language" };
  if (id === "ehentai-account")
    return { tab: "sources", section: "ehentai-account" };
  if (id === "nhentai-api-key") return { tab: "sources", section: "nhentai" };
  if (id === "downloader") return { tab: "downloads", section: "downloader" };
  if (id === "notifications")
    return { tab: "notifications", section: "notifications" };
  return { tab: "account", section: "account-security" };
}
const draftTab = (id: string) => draftLocation(id).tab;

/** Draft ids whose field errors should show even on untouched fields (after a save attempt). */
const RevealContext = React.createContext<ReadonlySet<string>>(new Set());
const useRevealed = (id: string) => React.useContext(RevealContext).has(id);

function SectionHeader({
  icon,
  title,
  children,
}: {
  icon: React.ReactNode;
  title: string;
  children?: React.ReactNode;
}) {
  return (
    <CardHeader className="flex-row flex-wrap items-center justify-between gap-2">
      <CardTitle as="h2" className="flex min-w-0 items-center gap-2">
        <span aria-hidden="true" className="text-muted">
          {icon}
        </span>{" "}
        <span className="break-words">{title}</span>
      </CardTitle>
      {children ? (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {children}
        </div>
      ) : null}
    </CardHeader>
  );
}

/** A section's save state plus a way to undo just that section. Saving lives in the page save bar. */
function SectionStatus({
  draft,
  label,
  hideSaved = false,
}: {
  draft: Pick<
    ReturnType<typeof useSettingsDraft>,
    "status" | "error" | "valid" | "dirty" | "pending" | "discard"
  >;
  label: string;
  hideSaved?: boolean;
}) {
  return (
    <>
      <DraftFeedback draft={draft} hideSaved={hideSaved} />
      {draft.dirty && !draft.pending && (
        <Button
          size="sm"
          variant="ghost"
          onClick={draft.discard}
          aria-label={`Revert ${label} changes`}
        >
          <RotateCcw className="h-3.5 w-3.5" /> Revert
        </Button>
      )}
    </>
  );
}

const patchSettings = (qc: QueryClient, patch: Partial<SettingsType>) =>
  qc.setQueryData<SettingsType>(["settings"], (current) =>
    current ? { ...current, ...patch } : current
  );

/** Keep the instruction and validation message attached to their field. */
function SettingsInput({
  id,
  label,
  wrapperClassName,
  error,
  hint,
  ...props
}: React.InputHTMLAttributes<HTMLInputElement> & {
  id: string;
  /** Leave out where something else labels the field or shares its column. */
  label?: React.ReactNode;
  wrapperClassName?: string;
  error?: string | false;
  hint?: React.ReactNode;
}) {
  const describedBy =
    [
      props["aria-describedby"],
      hint ? `${id}-hint` : "",
      error ? `${id}-error` : "",
    ]
      .filter(Boolean)
      .join(" ") || undefined;
  const field = (
    <>
      <Input
        {...props}
        id={id}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
      />
      {hint && (
        <p id={`${id}-hint`} className="text-sm text-muted">
          {hint}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
    </>
  );
  if (!label) return field;
  return (
    <Field
      inline={props.type === "number" && !wrapperClassName}
      className={wrapperClassName}
    >
      <Label htmlFor={id}>{label}</Label>
      {field}
    </Field>
  );
}

/** An external help link that keeps a full touch target on phones. */
function HelpLink({
  href,
  children,
}: {
  href: string;
  children: React.ReactNode;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="inline-flex min-h-11 items-center self-start text-sm text-primary underline underline-offset-2 sm:min-h-0"
    >
      {children}
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

/** Field-level validation: show a field's error only after that field was edited and blurred. */
function useFieldTouched() {
  const [touched, setTouched] = React.useState<Record<string, boolean>>({});
  const onBlur = (key: string) => () =>
    setTouched((current) =>
      current[key] ? current : { ...current, [key]: true }
    );
  return { touched, onBlur };
}

function httpUrlError(value: string, httpsOnly = false) {
  try {
    const url = new URL(value);
    if (
      httpsOnly
        ? url.protocol === "https:"
        : ["http:", "https:"].includes(url.protocol)
    )
      return "";
  } catch {
    /* The field explains the expected URL format. */
  }
  return httpsOnly
    ? "Enter a complete URL starting with https://."
    : "Enter a complete URL starting with http:// or https://.";
}

function numberError(
  value: string | number,
  min: number,
  max?: number,
  integer = false
) {
  const number = Number(value);
  if (
    String(value).trim() !== "" &&
    Number.isFinite(number) &&
    number >= min &&
    (max === undefined || number <= max) &&
    (!integer || Number.isInteger(number))
  )
    return "";
  return max !== undefined
    ? `Enter ${integer ? "a whole number" : "a number"} from ${min} to ${max}.`
    : `Enter ${integer ? "a whole number" : "a number"} of ${min} or more.`;
}

/** Shown when a save was refused because the saved values are newer. */
const CHANGED_ELSEWHERE =
  "Changed in another tab. Review your changes, then save again to replace the saved values.";

function folderError(value: string) {
  return /^(?:\/|[a-z]:[\\/]|\\\\)/i.test(value.trim()) && !value.includes("\0")
    ? ""
    : "Enter an absolute folder path, such as /downloads or C:\\Manga.";
}

const sentence = (text: string) => {
  const trimmed = text.trim();
  return /[.!?…]$/.test(trimmed) ? trimmed : `${trimmed}.`;
};
const capitalize = (text: string) =>
  text.charAt(0).toUpperCase() + text.slice(1);

/**
 * Turn a Kavita connection failure into a cause the user can act on. The
 * server already explains HTTP failures (bad key, wrong path); network-level
 * failures arrive as bare runtime messages such as "fetch failed".
 */
function describeKavitaProblem(raw: string): {
  cause: string;
  detail?: string;
} {
  const text = raw
    .replace(/^Saved, but connection test failed:\s*/i, "")
    .trim();
  if (/ECONNREFUSED/i.test(text))
    return {
      cause:
        "Kavita refused the connection. Check the port and that Kavita is running.",
      detail: text,
    };
  if (/ETIMEDOUT|timed? ?out|aborted/i.test(text))
    return {
      cause:
        "Kavita did not answer in time. Check the address and the network between H-Tosho and Kavita.",
      detail: text,
    };
  if (/fetch failed|ENOTFOUND|EAI_AGAIN|getaddrinfo|network|socket/i.test(text))
    return {
      cause:
        "H-Tosho could not reach this address. Check the host name and port, and that Kavita is running and reachable from H-Tosho's container.",
      detail: text,
    };
  return { cause: sentence(text || "The connection test failed.") };
}

type ConnectionNotice = {
  tone: "success" | "warning" | "danger";
  title: string;
  cause?: string;
  detail?: string;
  canRestore?: boolean;
};
/** One place to save or discard every changed section, pinned while anything is unsaved. */
function SettingsSaveBar({ onShow }: { onShow: (ids: string[]) => void }) {
  const drafts = useSettingsNavigation();
  const [saving, setSaving] = React.useState(false);
  const [result, setResult] = React.useState<{
    ok: boolean;
    text: string;
    /** Sections a failed save left unsaved. */
    unsaved?: string[];
  } | null>(null);
  const isMac = /Mac|iPhone|iPad/i.test(navigator.platform);
  // A new edit clears the last "Saved" message.
  const dirtyChanged = useDepsChanged([drafts.dirty]);
  if (dirtyChanged && drafts.dirty && result?.ok) setResult(null);
  React.useEffect(() => {
    if (!result?.ok) return undefined;
    const timer = window.setTimeout(() => setResult(null), 3000);
    return () => window.clearTimeout(timer);
  }, [result]);
  const save = React.useCallback(async () => {
    if (saving || drafts.pending || !drafts.dirty) return;
    if (drafts.invalid.length) {
      onShow(drafts.invalid.map((entry) => entry.id));
      return;
    }
    setSaving(true);
    setResult(null);
    try {
      await drafts.saveAll();
      setResult({ ok: true, text: "All changes saved." });
    } catch (cause) {
      setResult({
        ok: false,
        text: `${errorMessage(cause)} Unsaved changes are kept so you can try again.`,
        unsaved: cause instanceof SaveAllError ? cause.ids : undefined,
      });
    } finally {
      setSaving(false);
    }
  }, [drafts, onShow, saving]);
  React.useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        document.querySelector('[role="dialog"],dialog[open]') ||
        !(event.ctrlKey || event.metaKey) ||
        event.key.toLowerCase() !== "s" ||
        event.altKey ||
        event.shiftKey
      )
        return;
      event.preventDefault();
      void save();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [save]);
  if (!drafts.dirty && !saving && !result) return null;
  const busy = saving || drafts.pending;
  const summary = joinLabels(drafts.labels);
  return (
    <div
      role="region"
      aria-label="Unsaved settings"
      className="settings-save-bar sticky z-20 mt-2 flex flex-col gap-3 rounded-xl border border-border-2 bg-surface p-3 sm:flex-row sm:items-center sm:gap-4 sm:px-4"
    >
      <div role="status" aria-live="polite" className="min-w-0 flex-1 text-sm">
        {busy ? (
          <p className="flex items-center gap-2 text-muted">
            <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />{" "}
            Saving changes…
          </p>
        ) : result && !result.ok ? (
          <p className="flex items-start gap-2 break-words text-danger">
            <XCircle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
            <span className="min-w-0">
              {result.text}
              {result.unsaved?.length ? (
                <>
                  {" "}
                  <button
                    type="button"
                    className="font-medium underline underline-offset-2"
                    onClick={() => onShow(result.unsaved ?? [])}
                  >
                    Show me
                  </button>
                </>
              ) : null}
            </span>
          </p>
        ) : result?.ok && !drafts.dirty ? (
          <p className="flex items-center gap-2 text-success">
            <CheckCircle2 aria-hidden="true" className="h-4 w-4 shrink-0" />
            {result.text}
          </p>
        ) : drafts.invalid.length > 0 ? (
          <p className="flex flex-wrap items-center gap-x-2 text-danger">
            <span className="break-words">
              Fix the highlighted fields in{" "}
              {drafts.invalid.map((entry) => entry.label).join(", ")} before
              saving.
            </span>
            <button
              type="button"
              className="font-medium underline underline-offset-2"
              onClick={() => onShow(drafts.invalid.map((entry) => entry.id))}
            >
              Show me
            </button>
          </p>
        ) : (
          <p className="line-clamp-2 break-words">
            <span className="font-medium">Unsaved changes</span>
            <span className="text-muted"> in {summary}</span>
          </p>
        )}
      </div>
      {drafts.dirty && (
        <div className="flex shrink-0 items-center gap-2">
          <Button
            variant="outline"
            className="flex-1 sm:flex-none"
            disabled={busy}
            onClick={() => {
              drafts.discardAll();
              setResult(null);
            }}
          >
            Discard
          </Button>
          <Button
            className="flex-1 sm:flex-none"
            disabled={busy}
            onClick={() => void save()}
            aria-keyshortcuts={isMac ? "Meta+S" : "Control+S"}
            title={isMac ? "Save changes (⌘S)" : "Save changes (Ctrl+S)"}
          >
            {busy ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Save className="h-4 w-4" />
            )}{" "}
            Save changes <Kbd>{isMac ? "⌘S" : "Ctrl+S"}</Kbd>
          </Button>
        </div>
      )}
    </div>
  );
}

const AppearanceCard = React.memo(function AppearanceCard() {
  const { theme, setTheme } = useTheme();
  const options: { id: Theme; label: string; icon: typeof Monitor }[] = [
    { id: "system", label: "System", icon: Monitor },
    { id: "light", label: "Light", icon: Sun },
    { id: "dark", label: "Dark", icon: Moon },
  ];
  return (
    <Card id="appearance">
      <SectionHeader
        icon={<Palette className="h-4 w-4" />}
        title="Appearance"
      />
      <CardContent>
        <SegmentedControl
          items={options.map((option) => ({
            id: option.id,
            label: option.label,
            icon: <option.icon className="h-4 w-4 shrink-0" />,
          }))}
          value={theme}
          onChange={setTheme}
          label="Theme"
          className="sm:max-w-md"
          itemClassName="px-2 text-xs sm:px-3 sm:text-sm"
        />
        <p className="mt-2 text-sm text-muted">
          Applies immediately. System follows your device's light or dark
          setting.
        </p>
      </CardContent>
    </Card>
  );
});

function DoujinFeaturesCard() {
  const { doujinFeatures, setDoujinFeatures } = useAuth();
  const toggle = useMutation({ mutationFn: setDoujinFeatures });
  return (
    <Card id="doujin-features" className="scroll-mt-16">
      <SectionHeader
        icon={<Download className="h-4 w-4" />}
        title="Doujinshi features"
      >
        <Switch
          aria-label="Doujinshi features"
          aria-describedby="doujin-features-description"
          checked={doujinFeatures === "on"}
          disabled={toggle.isPending}
          onCheckedChange={(enabled) => toggle.mutate(enabled)}
        />
      </SectionHeader>
      <CardContent
        id="doujin-features-description"
        className="text-sm text-muted"
      >
        Gallery sites show adult content. Turning this off stops
        recommendations, Following checks and Better Edition Searches. Running
        downloads finish. Queued downloads wait until you turn it back on. Your
        files, follows and history stay saved.
        {toggle.error && (
          <p role="alert" className="mt-2 text-danger">
            {toggle.error.message}
          </p>
        )}
      </CardContent>
    </Card>
  );
}

/** The anonymous usage report's switch. It saves at once and rolls back if the server refuses. */
const UsageDataCard = React.memo(function UsageDataCard({
  enabled,
}: {
  enabled: boolean;
}) {
  const qc = useQueryClient();
  const setSaved = (value: boolean) =>
    patchSettings(qc, { sendUsageData: value });
  const toggle = useMutation({
    mutationFn: (next: boolean) => saveUsageData(next),
    onMutate: async (next) => {
      await qc.cancelQueries({ queryKey: ["settings"] });
      setSaved(next);
      return { previous: !next };
    },
    onSuccess: (_reply, next) =>
      toast({
        tone: "success",
        title: next
          ? "Anonymous usage data turned on"
          : "Anonymous usage data turned off",
      }),
    onError: (error, _next, context) => {
      if (context) setSaved(context.previous);
      notifyError("Could not update anonymous usage data")(error);
    },
  });
  return (
    <Card id="usage-data" className="scroll-mt-16">
      <SectionHeader
        icon={<ChartNoAxesColumn className="h-4 w-4" />}
        title="Usage data"
      />
      <CardContent className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-3">
          <Label htmlFor="send-usage-data">Send anonymous usage data</Label>
          <Switch
            id="send-usage-data"
            aria-label="Send anonymous usage data"
            checked={enabled}
            disabled={toggle.isPending}
            onCheckedChange={(next) => toggle.mutate(next)}
          />
        </div>
        <p className="text-sm text-muted">
          Once a day, sends the app version, platform, which sources and
          features are set up, and size ranges such as how many series are
          matched, under a random ID. Never addresses, names, API keys,
          searches, titles or paths. Turning it off deletes the ID. Setting{" "}
          <code className="font-mono text-foreground">DO_NOT_TRACK=1</code> also
          turns it off.
        </p>
      </CardContent>
    </Card>
  );
});

const AccountSettingsCard = React.memo(function AccountSettingsCard() {
  const auth = useAuth();
  const { touched, onBlur } = useFieldTouched();
  const revealed = useRevealed("account");
  const accountSource = React.useMemo<AccountDraft>(
    () => ({
      currentPassword: "",
      username: auth.username ?? "",
      password: "",
      confirmPassword: "",
    }),
    [auth.username]
  );
  const account = useSettingsDraft({
    id: "account",
    label: "Account security",
    initial: accountSource,
    source: accountSource,
    valid: (value) =>
      Boolean(
        value.currentPassword &&
        value.username.trim() &&
        value.username.length <= 100 &&
        value.password.length >= 8 &&
        value.password === value.confirmPassword
      ),
    save: async (value) => {
      await changeCredentials(
        value.currentPassword,
        value.username,
        value.password
      );
      await auth.refresh();
      return {
        currentPassword: "",
        username: value.username,
        password: "",
        confirmPassword: "",
      };
    },
  });
  const { currentPassword, username, password, confirmPassword } =
    account.value;
  const show = (key: string) => touched[key] || revealed;
  const [open, setOpen] = React.useState(false);
  // Invalid fields open the section once, then it can be closed again.
  const accountCheckChanged = useDepsChanged([revealed, account.valid]);
  if (accountCheckChanged && revealed && !account.valid && !open) setOpen(true);
  const setField =
    (key: keyof typeof account.value) =>
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const next = event.target.value;
      account.setValue((value) => ({ ...value, [key]: next }));
    };
  const passwordShort = password.length < 8;
  return (
    <Card id="account-security" className="scroll-mt-16">
      <SectionHeader
        icon={<LockKeyhole className="h-4 w-4" />}
        title="Account security"
      >
        <SectionStatus draft={account} label="account" />
      </SectionHeader>
      <Disclosure
        label="Change username or password"
        open={open}
        onToggle={(event) => setOpen(event.currentTarget.open)}
        summaryClassName="p-3 text-foreground sm:p-4"
      >
        <CardContent className="pt-0 sm:pt-0">
          <form
            className="flex max-w-xl flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              account.submit();
            }}
          >
            <SettingsInput
              label="Current password"
              id="current-password"
              type="password"
              autoComplete="current-password"
              required
              value={currentPassword}
              onChange={setField("currentPassword")}
              onBlur={onBlur("currentPassword")}
              hint="Required to confirm any change to this account."
              error={
                show("currentPassword") &&
                !currentPassword &&
                "Enter your current password to confirm this change."
              }
            />
            <SettingsInput
              label="Username"
              id="account-username"
              autoComplete="username"
              required
              maxLength={100}
              value={username}
              onChange={setField("username")}
              onBlur={onBlur("username")}
              error={
                show("username") && !username.trim() && "Enter a username."
              }
            />
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <SettingsInput
                label="New password"
                id="new-password"
                type="password"
                autoComplete="new-password"
                required
                minLength={8}
                value={password}
                onChange={setField("password")}
                onBlur={onBlur("password")}
                hint={
                  show("password") && passwordShort
                    ? undefined
                    : "At least 8 characters."
                }
                error={
                  show("password") &&
                  passwordShort &&
                  "Use at least 8 characters."
                }
              />
              <SettingsInput
                label="Confirm new password"
                id="confirm-new-password"
                type="password"
                autoComplete="new-password"
                required
                minLength={8}
                value={confirmPassword}
                onChange={setField("confirmPassword")}
                onBlur={onBlur("confirmPassword")}
                error={
                  confirmPassword && password !== confirmPassword
                    ? "The passwords do not match."
                    : show("confirmPassword") &&
                        !passwordShort &&
                        !confirmPassword
                      ? "Enter the new password again."
                      : undefined
                }
              />
            </div>
            {/* Enter submits; the page save bar is the visible Save action. */}
            <button
              type="submit"
              className="sr-only"
              tabIndex={-1}
              aria-hidden="true"
            >
              Save account
            </button>
          </form>
        </CardContent>
      </Disclosure>
    </Card>
  );
});

/**
 * A draft setter for a section that shows a message about its values (a test
 * result, say): an edit clears the message, which described the old values.
 */
function clearingSetter<T>(
  setValue: (next: React.SetStateAction<T>) => void,
  clear: () => void
): (next: React.SetStateAction<T>) => void {
  return (next) => {
    clear();
    setValue(next);
  };
}

const SAME_KAVITA_SERVER =
  "H-Tosho recognized the same Kavita server at its new address. Your matches, Protected Fields, library settings and history were kept.";

const CONFIRMED_KAVITA_SERVER =
  "Your matches, Protected Fields, library settings and history moved to the new address.";

const KavitaConnectionCard = React.memo(function KavitaConnectionCard() {
  const qc = useQueryClient();
  const kavita = useQuery({
    queryKey: queryKeys.kavitaStatus(),
    queryFn: kavitaStatus,
    staleTime: QUERY_STALE_TIME.SIDEBAR_POLL,
  });
  const [notice, setNotice] = React.useState<ConnectionNotice | null>(null);
  // Open while a save waits for the user to say whether it is the same server.
  const [question, setQuestion] = React.useState<{
    problem?: string;
    answer: (sameServer: boolean | null) => void;
  } | null>(null);
  const savedBaseUrl = kavita.data ? (kavita.data.baseUrl ?? "") : undefined;
  const connectionSource = React.useMemo(
    () =>
      savedBaseUrl === undefined
        ? undefined
        : { baseUrl: savedBaseUrl, apiKey: "" },
    [savedBaseUrl]
  );
  // The server sends the saved key only to the address it was saved for.
  const savedKeyFits = (baseUrl: string) =>
    Boolean(kavita.data?.hasApiKey) &&
    kavitaConnectionKey(baseUrl) === kavitaConnectionKey(savedBaseUrl ?? "");
  const connection = useSettingsDraft({
    id: "connection",
    label: "Kavita connection",
    initial: { baseUrl: "", apiKey: "" },
    source: connectionSource,
    onDiscard: () => setNotice(null),
    valid: (value) =>
      !httpUrlError(value.baseUrl) &&
      (value.apiKey.trim() !== "" || savedKeyFits(value.baseUrl)),
    save: async (value) => {
      let result = await saveConnection(value);
      const asked = result.askSameServer === true;
      if (asked) {
        const { error } = result;
        const sameServer = await new Promise<boolean | null>((resolve) =>
          setQuestion({
            problem: error ? describeKavitaProblem(error).cause : undefined,
            answer: resolve,
          })
        );
        setQuestion(null);
        if (sameServer === null)
          throw new Error("The current connection is still in use.");
        result = await saveConnection(value, sameServer);
      }
      if (!result.saved) throw new Error(result.test);
      await applyKavitaConnectionSave(qc, {
        saved: value,
        result,
      });
      const problem = result.connected
        ? undefined
        : describeKavitaProblem(result.test);
      const cause = [
        problem?.cause,
        result.recordsMoved &&
          (asked ? CONFIRMED_KAVITA_SERVER : SAME_KAVITA_SERVER),
      ]
        .filter(Boolean)
        .join(" ");
      setNotice(
        problem
          ? {
              tone: "warning",
              title: "Saved, but the connection test failed.",
              ...problem,
              cause,
              canRestore: result.canRestore,
            }
          : {
              tone: "success",
              title: `Saved. ${sentence(result.test)}`,
              cause: cause || undefined,
            }
      );
      return { ...value, apiKey: "" };
    },
  });
  const conn = connection.value;
  // A notice describes the values it was shown for, so an edit clears it.
  const setConn = clearingSetter(connection.setValue, () => setNotice(null));
  const connTouched = useFieldTouched();
  const revealed = useRevealed("connection");
  const testKavita = useMutation({
    // Tests the entered values (or the saved ones when the fields are blank) without persisting anything.
    mutationFn: () =>
      testConnection({ baseUrl: conn.baseUrl, apiKey: conn.apiKey }),
    onSuccess: (result) =>
      setNotice(
        result.connected
          ? {
              tone: "success",
              title: `Test passed. ${sentence(result.test)}`,
              cause: connection.dirty
                ? "Save changes to use this connection."
                : undefined,
            }
          : {
              tone: "danger",
              title: "Test failed.",
              ...describeKavitaProblem(result.test),
            }
      ),
    onError: (error) =>
      setNotice({
        tone: "danger",
        title: "Could not run the connection test.",
        cause: `${sentence(errorMessage(error))} Try again.`,
      }),
  });
  const revertConnection = useMutation({
    mutationFn: restoreConnection,
    onSuccess: (result) => {
      // The restored address is the saved one now, so the form takes it over.
      qc.setQueryData<KavitaStatus>(
        queryKeys.kavitaStatus(),
        (current) => current && { ...current, baseUrl: result.baseUrl }
      );
      void qc.invalidateQueries({ queryKey: queryKeys.kavitaStatus() });
      setNotice({ tone: "success", title: "Previous connection restored." });
    },
    onError: (error) =>
      setNotice({
        tone: "danger",
        title: "Could not restore the previous connection.",
        cause: `${sentence(errorMessage(error))} Try again.`,
      }),
  });
  const state = !kavita.data
    ? kavita.isError
      ? "unknown"
      : "checking"
    : !kavita.data.configured
      ? "unconfigured"
      : kavita.data.error
        ? "error"
        : "connected";
  // With no fresh result to report, the saved connection's own problem is the one message.
  const savedProblem: ConnectionNotice | null = kavita.isError
    ? {
        tone: "danger",
        title: "Could not check the saved connection.",
        cause: `${sentence(errorMessage(kavita.error))} Reload the page to try again.`,
      }
    : kavita.data?.configured && kavita.data.error
      ? {
          tone: "danger",
          title: "Your saved Kavita connection isn't working.",
          ...describeKavitaProblem(kavita.data.error),
        }
      : null;
  const shown = testKavita.isPending
    ? null
    : (notice ?? (connection.dirty ? null : savedProblem));
  const usesSavedKey = savedKeyFits(conn.baseUrl);
  const needsKeyForNewAddress =
    Boolean(kavita.data?.hasApiKey) && !usesSavedKey;
  const keyHint = needsKeyForNewAddress
    ? "The server address changed, so enter its Auth Key. H-Tosho only sends the saved key to the address it was saved for."
    : usesSavedKey
      ? "A key is saved. Leave blank to keep it. To replace it, create an admin key in Kavita under User Settings → Manage Auth Keys."
      : "Create an admin key in Kavita under User Settings → Manage Auth Keys.";

  return (
    <Card
      id="kavita-connection"
      className={cn(
        "scroll-mt-16",
        state === "unconfigured" && "border-primary/40"
      )}
    >
      <SectionHeader
        icon={<Plug className="h-4 w-4" />}
        title="Kavita connection"
      >
        <SectionStatus draft={connection} label="connection" hideSaved />
        <Badge
          role="status"
          tone={
            state === "connected"
              ? "success"
              : state === "error"
                ? "danger"
                : state === "unconfigured"
                  ? "warning"
                  : "muted"
          }
        >
          {state === "checking"
            ? "Checking…"
            : state === "unknown"
              ? "Status unavailable"
              : state === "unconfigured"
                ? "Not configured"
                : state === "error"
                  ? "Can't reach Kavita"
                  : `Connected · Kavita ${kavita.data?.version ?? ""}`.trim()}
        </Badge>
      </SectionHeader>
      <CardContent className="flex flex-col gap-3">
        {state === "unconfigured" && (
          <p className="text-sm">
            <span className="font-medium">Start here.</span>{" "}
            <span className="text-muted">
              Libraries, metadata review and auto-scan all need a working
              connection to your Kavita server.
            </span>
          </p>
        )}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <SettingsInput
            label="Server address"
            id="kavita-base-url"
            type="url"
            autoComplete="url"
            spellCheck={false}
            disabled={connection.pending || testKavita.isPending}
            value={conn.baseUrl}
            onChange={(e) => setConn({ ...conn, baseUrl: e.target.value })}
            onBlur={connTouched.onBlur("baseUrl")}
            placeholder="e.g. http://kavita:5000"
            error={
              (connTouched.touched.baseUrl || revealed) &&
              httpUrlError(conn.baseUrl)
            }
            hint="The address without /api. In Docker, use an address reachable from H-Tosho's container."
          />
          <div className="flex flex-col gap-1">
            <Label htmlFor="kavita-auth-key">Auth Key</Label>
            <SettingsInput
              id="kavita-auth-key"
              type="password"
              autoComplete="off"
              disabled={connection.pending || testKavita.isPending}
              value={conn.apiKey}
              onChange={(e) => setConn({ ...conn, apiKey: e.target.value })}
              onBlur={connTouched.onBlur("apiKey")}
              placeholder={usesSavedKey ? "Saved key" : "Kavita admin Auth Key"}
              error={
                (connTouched.touched.apiKey || revealed) &&
                !conn.apiKey.trim() &&
                !usesSavedKey &&
                "Enter an Auth Key for a Kavita admin account."
              }
              hint={keyHint}
            />
            <HelpLink href="https://www.kavitareader.com/docs/api/">
              Kavita Auth Key help
            </HelpLink>
          </div>
        </div>
        {shown && (
          <Notice
            tone={shown.tone}
            title={shown.title}
            action={
              shown.canRestore && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => revertConnection.mutate()}
                  disabled={revertConnection.isPending}
                >
                  {revertConnection.isPending ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <RotateCcw className="h-3.5 w-3.5" />
                  )}{" "}
                  Revert to previous connection
                </Button>
              )
            }
          >
            {shown.cause}
            {shown.detail && (
              <p className="text-xs text-muted">
                Details: <span className="font-mono">{shown.detail}</span>
              </p>
            )}
          </Notice>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <Button
            variant="outline"
            onClick={() => {
              setNotice(null);
              testKavita.mutate();
            }}
            disabled={connection.pending || testKavita.isPending}
            aria-describedby="kavita-test-hint"
          >
            {testKavita.isPending && (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            )}{" "}
            {testKavita.isPending ? "Testing…" : "Test connection"}
          </Button>
          <p id="kavita-test-hint" className="text-sm text-muted">
            {connection.dirty
              ? "Tests the values above without saving them."
              : "Tests the saved connection."}
          </p>
        </div>
      </CardContent>
      {question && <SameServerDialog {...question} />}
    </Card>
  );
});

/** Kavita reports its own mount paths; local folders are where H-Tosho can actually edit CBZs. */
const KavitaLibraryFoldersCard = React.memo(function LibraryFoldersCard() {
  const { data: connected = false } = useQuery({
    queryKey: queryKeys.kavitaStatus(),
    queryFn: kavitaStatus,
    staleTime: QUERY_STALE_TIME.SIDEBAR_POLL,
    select: (status) => status.configured && !status.error,
  });
  const qc = useQueryClient();
  const libs = useQuery({
    queryKey: queryKeys.libraries(),
    queryFn: libraries,
    enabled: connected,
  });
  const mappings = useQuery({
    queryKey: ["library-path-mappings"],
    queryFn: getLibraryPathMappings,
    staleTime: QUERY_STALE_TIME.CONFIG,
  });
  const revealed = useRevealed("library-folders");
  const folders = useSettingsDraft({
    id: "library-folders",
    label: "Kavita library folders",
    initial: [],
    source: mappings.data?.libraryPathMappings,
    valid: (value) =>
      value.every(
        (mapping) =>
          !folderError(mapping.kavitaPath) && !folderError(mapping.localPath)
      ),
    save: async (value) => {
      const { libraryPathMappings } = await saveLibraryPathMappings(value);
      qc.setQueryData(["library-path-mappings"], { libraryPathMappings });
      void qc.invalidateQueries({ queryKey: queryKeys.cbzRoots() });
      void qc.invalidateQueries({ queryKey: queryKeys.cbzSeriesFiles() });
      return libraryPathMappings;
    },
  });
  const draft = folders.value;
  const setDraft = folders.setValue;
  const libraryPaths = (libs.data ?? []).flatMap((lib) =>
    lib.paths.map((remote) => ({
      id: lib.id,
      name: lib.name,
      remote,
    }))
  );
  const known = new Set(
    libraryPaths.map(({ remote }) => remoteRootKey(remote))
  );
  const other = (draft ?? [])
    .map((mapping, index) => ({ mapping, index }))
    .filter(({ mapping }) => !known.has(remoteRootKey(mapping.kavitaPath)));
  const setPath = (remote: string, local: string) => {
    setDraft((current) => {
      const next = [...(current ?? [])];
      const index = next.findIndex(
        (mapping) => remoteRootKey(mapping.kavitaPath) === remoteRootKey(remote)
      );
      if (index < 0 && local)
        next.push({ kavitaPath: remote, localPath: local });
      else if (index >= 0 && !local) next.splice(index, 1);
      else if (index >= 0)
        next[index] = { kavitaPath: remote, localPath: local };
      return next;
    });
  };
  const waitingForKavita = !connected && draft.length === 0;

  return (
    <Card id="library-folders" className="scroll-mt-16">
      <SectionHeader
        icon={<FolderTree className="h-4 w-4" />}
        title="Kavita library folders"
      >
        <SectionStatus draft={folders} label="library folder" />
      </SectionHeader>
      <CardContent className="flex flex-col gap-3">
        {mappings.isError ? (
          <ErrorState
            title="Could not load library folders"
            description={errorMessage(mappings.error)}
            onRetry={() => void mappings.refetch()}
          />
        ) : !mappings.data ? (
          <p role="status" className="text-sm text-muted">
            Loading library folders…
          </p>
        ) : waitingForKavita ? (
          <p className="text-sm text-muted">
            Connect Kavita first. Each of its library folders will be listed
            here so you can tell H-Tosho where that folder is mounted.
          </p>
        ) : (
          <>
            <p className="text-sm text-muted">
              Where each Kavita library folder is mounted inside H-Tosho, with
              write access, so H-Tosho can edit CBZ files and titles. This does
              not change the download output folder.
            </p>
            {libs.isError && (
              <div className="flex flex-wrap items-center gap-2">
                <p role="alert" className="break-words text-sm text-danger">
                  Could not load Kavita libraries.{" "}
                  {sentence(errorMessage(libs.error))}
                </p>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void libs.refetch()}
                >
                  Retry
                </Button>
              </div>
            )}
            {libraryPaths.map(({ id, name, remote }) => {
              const localPath =
                draft.find(
                  (mapping) =>
                    remoteRootKey(mapping.kavitaPath) === remoteRootKey(remote)
                )?.localPath ?? "";
              return (
                <SettingsInput
                  key={`${id}:${remote}`}
                  id={`library-folder-${id}-${remote}`}
                  label={
                    <>
                      {name}{" "}
                      <span className="font-mono text-xs text-muted">
                        {remote}
                      </span>
                    </>
                  }
                  aria-label={`H-Tosho folder for ${name}: ${remote}`}
                  aria-describedby="library-folders-hint"
                  value={localPath}
                  onChange={(e) => setPath(remote, e.target.value)}
                  placeholder="Same as Kavita's path"
                  error={localPath && folderError(localPath)}
                />
              );
            })}
            {other.map(({ mapping, index }) => (
              <div
                key={index}
                className="grid min-w-0 grid-cols-1 items-end gap-2 sm:grid-cols-[1fr_1fr_auto]"
              >
                <SettingsInput
                  label="Kavita folder"
                  wrapperClassName="min-w-0"
                  id={`extra-kavita-path-${index}`}
                  value={mapping.kavitaPath}
                  onChange={(e) =>
                    setDraft(
                      draft.map((m, i) =>
                        i === index ? { ...m, kavitaPath: e.target.value } : m
                      )
                    )
                  }
                  placeholder="e.g. /media/Manga"
                  error={
                    (mapping.kavitaPath || revealed) &&
                    folderError(mapping.kavitaPath)
                  }
                />
                <SettingsInput
                  label="H-Tosho folder"
                  wrapperClassName="min-w-0"
                  id={`extra-local-path-${index}`}
                  value={mapping.localPath}
                  onChange={(e) =>
                    setDraft(
                      draft.map((m, i) =>
                        i === index ? { ...m, localPath: e.target.value } : m
                      )
                    )
                  }
                  placeholder="e.g. /mnt/manga"
                  error={
                    (mapping.localPath || revealed) &&
                    folderError(mapping.localPath)
                  }
                />
                <Button
                  type="button"
                  variant="ghost"
                  aria-label={`Remove extra folder mapping ${index + 1}`}
                  onClick={() => setDraft(draft.filter((_, i) => i !== index))}
                >
                  <X className="h-4 w-4" /> Remove
                </Button>
              </div>
            ))}
            <p id="library-folders-hint" className="text-sm text-muted">
              Leave a folder empty when H-Tosho can use Kavita's path as is. Add
              a folder for a nested mount or a root Kavita does not list.
            </p>
            <Button
              type="button"
              variant="outline"
              className="self-start"
              onClick={() =>
                setDraft([...draft, { kavitaPath: "", localPath: "" }])
              }
            >
              <Plus className="h-4 w-4" /> Add folder
            </Button>
          </>
        )}
      </CardContent>
    </Card>
  );
});

const AutoScanCard = React.memo(function AutoScanCard({
  hours,
  refreshDays,
}: {
  hours: number;
  refreshDays: number;
}) {
  const qc = useQueryClient();
  const refresh = useSettingsDraft({
    id: "match-refresh",
    label: "Provider update checks",
    initial: "7",
    source: String(refreshDays),
    valid: (value) => !numberError(value, 0, 60, true),
    save: async (value) => {
      await saveMatchRefreshInterval(Number(value));
      patchSettings(qc, { matchRefreshIntervalDays: Number(value) });
      return String(Number(value));
    },
  });
  const checkNow = useMutation({
    mutationFn: refreshMatchedSeries,
    onSuccess: (result) => {
      void qc.invalidateQueries({ queryKey: queryKeys.homeUpdates() });
      toast({
        tone: "info",
        title: result.alreadyRunning
          ? "Already checking for updates"
          : "Checking matched series",
        description:
          "Changes to each series’ matched source appear on Home for review. Nothing is applied automatically.",
      });
    },
    onError: notifyError("Could not check for provider updates"),
  });
  const polling = useSettingsDraft({
    id: "poll",
    label: "Auto-scan interval",
    initial: "12",
    source: String(hours),
    valid: (value) => !numberError(value, 0, 576),
    save: async (value) => {
      await savePollInterval(Number(value));
      patchSettings(qc, { pollIntervalHours: Number(value) });
      return String(Number(value));
    },
  });
  return (
    <Card id="auto-scan" className="scroll-mt-16">
      <SectionHeader
        icon={<Timer className="h-4 w-4" />}
        title="Auto-scan interval"
      >
        <div className="flex flex-wrap items-center gap-2">
          <SectionStatus draft={polling} label="auto-scan" />
          <SectionStatus draft={refresh} label="provider update checks" />
        </div>
      </SectionHeader>
      <CardContent className="flex flex-col gap-1">
        <Label htmlFor="scan-interval">Hours between background scans</Label>
        <SettingsInput
          id="scan-interval"
          type="number"
          inputMode="decimal"
          min={0}
          max={576}
          step="any"
          value={polling.value}
          onChange={(e) => polling.setValue(e.target.value)}
          className="w-full sm:w-28"
          hint="Checks Kavita for newly added series. Up to 576 hours (24 days); 0 turns automatic scans off."
          error={polling.dirty && numberError(polling.value, 0, 576)}
        />
        <Label htmlFor="match-refresh-interval" className="mt-4">
          Days between provider update checks
        </Label>
        <SettingsInput
          id="match-refresh-interval"
          type="number"
          inputMode="numeric"
          min={0}
          max={60}
          step={1}
          value={refresh.value}
          onChange={(e) => refresh.setValue(e.target.value)}
          className="w-full sm:w-28"
          hint="Re-reads each matched series from the exact source it is matched to and lists changes on Home for review. A different or better match is never suggested here. Up to 60 days; 0 turns these checks off."
          error={refresh.dirty && numberError(refresh.value, 0, 60, true)}
        />
        <Button
          type="button"
          variant="outline"
          className="mt-1 self-start"
          disabled={checkNow.isPending}
          onClick={() => checkNow.mutate()}
        >
          {checkNow.isPending ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : null}
          Check matched series now
        </Button>
      </CardContent>
    </Card>
  );
});

const TitleLanguageCard = React.memo(function TitleLanguageCard({
  saved,
}: {
  saved: TitleLanguage;
}) {
  const qc = useQueryClient();
  const language = useSettingsDraft({
    id: "title-language",
    label: "Title language",
    initial: "english",
    source: saved,
    save: async (value) => {
      await saveTitleLanguage(value);
      patchSettings(qc, { titleLanguage: value });
      // Both show the default title for the language that was saved before.
      void qc.invalidateQueries({ queryKey: queryKeys.identifyPreview() });
      void qc.invalidateQueries({ queryKey: queryKeys.homeUpdates() });
    },
  });
  return (
    <Card id="title-language" className="scroll-mt-16">
      <SectionHeader
        icon={<Languages className="h-4 w-4" />}
        title="Title language"
      >
        <SectionStatus draft={language} label="title language" />
      </SectionHeader>
      <CardContent className="flex flex-col gap-1">
        <Label htmlFor="title-language-choice">Preferred title</Label>
        <Select
          id="title-language-choice"
          aria-describedby="title-language-hint"
          value={language.value}
          onChange={(e) => {
            if (isTitleLanguage(e.target.value))
              language.setValue(e.target.value);
          }}
          className="w-full sm:w-64"
        >
          <TitleLanguageOptions />
        </Select>
        <p id="title-language-hint" className="text-sm text-muted">
          Used for new matches, syncs and provider update checks, unless a
          library overrides it in Library tools. Keep current title leaves
          titles out of automatic applies and update checks. When a series has
          no title in the chosen language, H-Tosho uses its English, romaji or
          native title, in that order. You can still choose any title when you
          review a match.
        </p>
      </CardContent>
    </Card>
  );
});

const MetadataProvidersCard = React.memo(function MetadataProvidersCard({
  savedOrder,
}: {
  savedOrder: string[];
}) {
  const qc = useQueryClient();
  const providers = useQuery({
    queryKey: queryKeys.providers(),
    queryFn: fetchProviders,
  });
  const provs = providers.data ?? [];
  const priorities = useSettingsDraft({
    id: "priorities",
    label: "Provider order",
    initial: [],
    source: savedOrder,
    save: async (value) => {
      await savePriorities(value);
      patchSettings(qc, { priorities: value });
    },
  });
  const order = priorities.value;
  const setOrder = priorities.setValue;
  const dragIndex = React.useRef<number | null>(null);
  const [reorderMessage, setReorderMessage] = React.useState("");
  const move = (from: number, to: number) => {
    if (to < 0 || to >= order.length || from === to) return;
    setReorderMessage(
      `${provs.find((provider) => provider.id === order[from])?.name ?? order[from]} moved to position ${to + 1} of ${order.length}. Save changes to apply.`
    );
    setOrder((prev) => {
      const next = [...prev];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return next;
    });
  };
  // Switches move at once; each provider rolls back alone if its save fails.
  const [togglingIds, setToggling] = usePendingSet<string>();
  const providerToggle = useMutation({
    mutationFn: (v: { id: string; name: string; enabled: boolean }) =>
      saveProvider(v.id, { enabled: v.enabled }),
    onMutate: async (v) => {
      setToggling(v.id, true);
      await qc.cancelQueries({ queryKey: queryKeys.providers() });
      const previous = qc
        .getQueryData<ProviderInfo[]>(queryKeys.providers())
        ?.find((provider) => provider.id === v.id)?.enabled;
      qc.setQueryData<ProviderInfo[]>(queryKeys.providers(), (current) =>
        patchProvider(current, v.id, { enabled: v.enabled })
      );
      return { previous };
    },
    onSuccess: (res, v) => {
      qc.setQueryData<ProviderInfo[]>(queryKeys.providers(), (current) =>
        patchProvider(current, v.id, res.provider)
      );
      toast({
        tone: "success",
        title: `${v.name} ${v.enabled ? "turned on" : "turned off"}`,
      });
    },
    onError: (error, v, context) => {
      if (context?.previous !== undefined)
        qc.setQueryData<ProviderInfo[]>(queryKeys.providers(), (current) =>
          patchProvider(current, v.id, { enabled: context.previous })
        );
      toast({
        tone: "danger",
        title: `Could not update ${v.name}`,
        description: errorMessage(error),
      });
    },
    onSettled: (_res, _error, v) => setToggling(v.id, false),
  });

  return (
    <Card id="metadata-providers" className="scroll-mt-16">
      <SectionHeader
        icon={<ListOrdered className="h-4 w-4" />}
        title="Metadata providers"
      >
        <SectionStatus draft={priorities} label="provider order" />
      </SectionHeader>
      <CardContent className="flex flex-col gap-3">
        {providers.isError ? (
          <ErrorState
            title="Could not load metadata providers"
            description={errorMessage(providers.error)}
            onRetry={() => void providers.refetch()}
          />
        ) : providers.isPending ? (
          <p role="status" className="text-sm text-muted">
            Loading metadata providers…
          </p>
        ) : provs.length === 0 ? (
          <div className="flex flex-col items-start gap-2">
            <p className="text-sm text-muted">
              No metadata providers are available. Check your installation, then
              reload providers.
            </p>
            <Button variant="outline" onClick={() => void providers.refetch()}>
              Reload providers
            </Button>
          </div>
        ) : (
          <>
            <p className="text-sm text-muted">
              All eligible sources are searched from top to bottom. Ties wait
              for review. Drag or use the arrows to change the order. On/off
              switches apply immediately.
            </p>
            <p role="status" aria-live="polite" className="sr-only">
              {reorderMessage}
            </p>
            <ol className="flex flex-col divide-y divide-border border-y border-border">
              {order.map((id, idx) => {
                const p = provs.find((x) => x.id === id);
                if (!p) return null;
                return (
                  <ProviderRow
                    key={id}
                    provider={p}
                    index={idx}
                    count={order.length}
                    onMove={move}
                    toggling={togglingIds.has(p.id)}
                    onToggle={(enabled) =>
                      providerToggle.mutate({ id: p.id, name: p.name, enabled })
                    }
                    dragProps={{
                      onDragStart: () => {
                        dragIndex.current = idx;
                      },
                      onDragEnd: () => {
                        dragIndex.current = null;
                      },
                      onDrop: () => {
                        const from = dragIndex.current;
                        dragIndex.current = null;
                        if (from !== null) move(from, idx);
                      },
                    }}
                  />
                );
              })}
            </ol>
          </>
        )}
      </CardContent>
    </Card>
  );
});

/** The providers list with one Metadata Provider's entry changed. */
function patchProvider(
  current: ProviderInfo[] | undefined,
  id: string,
  patch: Partial<ProviderInfo>
): ProviderInfo[] | undefined {
  return current?.map((provider) =>
    provider.id === id ? { ...provider, ...patch } : provider
  );
}

/** One provider: order, on/off, and (when it has any) its credentials and connection test. */
function ProviderRow({
  provider,
  index,
  count,
  onMove,
  toggling,
  onToggle,
  dragProps,
}: {
  provider: ProviderInfo;
  index: number;
  count: number;
  onMove: (from: number, to: number) => void;
  toggling: boolean;
  onToggle: (enabled: boolean) => void;
  dragProps: {
    onDragStart: () => void;
    onDragEnd: () => void;
    onDrop: () => void;
  };
}) {
  const qc = useQueryClient();
  const { touched, onBlur } = useFieldTouched();
  const draftId: `provider:${string}` = `provider:${provider.id}`;
  const revealed = useRevealed(draftId);
  const credentialsSource = React.useMemo(
    () => provider.credentials ?? {},
    [provider.credentials]
  );
  const [testMsg, setTestMsg] = React.useState<{
    ok: boolean;
    error?: string;
  } | null>(null);
  const credentials = useSettingsDraft({
    id: draftId,
    label: `${provider.name} credentials`,
    onDiscard: () => setTestMsg(null),
    initial: {},
    source: credentialsSource,
    valid: (value) =>
      !provider.requiresCredentials ||
      provider.credentialFields.every((field) =>
        Boolean(value[field.key]?.trim())
      ),
    save: async (value) => {
      const saved = await saveProvider(provider.id, {
        credentials: value,
      });
      qc.setQueryData<ProviderInfo[]>(queryKeys.providers(), (current) =>
        patchProvider(current, provider.id, saved.provider)
      );
    },
  });
  const creds = credentials.value;
  const needsSaved = provider.requiresCredentials && !provider.hasCredentials;
  const [open, setOpen] = React.useState(needsSaved && provider.enabled);
  // Invalid fields open the section once, then it can be closed again.
  const credentialsCheckChanged = useDepsChanged([revealed, credentials.valid]);
  if (credentialsCheckChanged && revealed && !credentials.valid && !open)
    setOpen(true);
  const test = useMutation({
    mutationFn: () => testProvider(provider.id),
    onSuccess: (r) => setTestMsg(r),
    onError: (error) =>
      setTestMsg({
        ok: false,
        error: `Could not run the test. ${sentence(errorMessage(error))} Try again.`,
      }),
  });
  // A test result describes the credentials and switch it ran with, so
  // changing either clears it.
  const setCredentials = clearingSetter(credentials.setValue, () =>
    setTestMsg(null)
  );
  const hasFields = provider.credentialFields.length > 0;
  const testBlocked = credentials.dirty
    ? "Save changes first to test the new credentials."
    : needsSaved
      ? "Add and save credentials first."
      : "";
  const testButton = (
    <Button
      size="sm"
      variant="outline"
      onClick={() => {
        setTestMsg(null);
        test.mutate();
      }}
      disabled={test.isPending || credentials.pending || Boolean(testBlocked)}
      aria-describedby={
        testBlocked ? `provider-${provider.id}-test-hint` : undefined
      }
      aria-label={hasFields ? undefined : `Test ${provider.name} connection`}
    >
      {test.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}{" "}
      {hasFields ? "Test saved credentials" : "Test"}
    </Button>
  );
  const result = testMsg && (
    <p
      role={testMsg.ok ? "status" : "alert"}
      className={cn(
        "flex min-w-0 items-start gap-1.5 break-words text-sm",
        testMsg.ok ? "text-success" : "text-danger"
      )}
    >
      {testMsg.ok ? (
        <CheckCircle2 aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
      ) : (
        <XCircle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
      )}
      {testMsg.ok
        ? `${provider.name} is reachable${hasFields ? " with the saved credentials" : ""}.`
        : sentence(
            testMsg.error ||
              "The connection failed. Check the saved credentials and try again."
          )}
    </p>
  );
  // Indent detail content to the provider name: grip + number + colour dot on wide screens.
  const indent = "pl-[2.875rem] sm:pl-[5.125rem]";
  return (
    <Item
      className="flex min-w-0 flex-col py-2"
      onDragOver={(e) => e.preventDefault()}
      onDrop={dragProps.onDrop}
    >
      <div
        draggable
        onDragStart={dragProps.onDragStart}
        onDragEnd={dragProps.onDragEnd}
        className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 sm:gap-x-3"
      >
        <GripVertical
          className="hidden h-4 w-4 shrink-0 cursor-grab text-muted active:cursor-grabbing sm:block"
          aria-hidden="true"
        />
        <span className="w-5 shrink-0 text-center text-xs tabular-nums text-muted">
          {index + 1}
        </span>
        <span
          aria-hidden="true"
          className="h-2.5 w-2.5 shrink-0 rounded-full"
          style={{ backgroundColor: PROVIDER_COLORS[provider.id] }}
        />
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="min-w-0 truncate text-sm font-medium">
            {provider.name}
          </span>
          {needsSaved && (
            <Badge tone={provider.enabled ? "warning" : "muted"}>
              {provider.enabled
                ? "On, but needs credentials"
                : "Needs credentials"}
            </Badge>
          )}
          <SectionStatus
            draft={credentials}
            label={`${provider.name} credential`}
          />
        </div>
        <div className="flex shrink-0 items-center justify-end gap-1 max-[420px]:w-full max-[420px]:pl-[2.875rem]">
          {!hasFields && (
            <span className="mr-1 max-[420px]:mr-auto">{testButton}</span>
          )}
          <Button
            size="icon"
            variant="ghost"
            aria-label={`Move ${provider.name} up`}
            disabled={index === 0}
            onClick={() => onMove(index, index - 1)}
          >
            <ArrowUp className="h-3.5 w-3.5" />
          </Button>
          <Button
            size="icon"
            variant="ghost"
            aria-label={`Move ${provider.name} down`}
            disabled={index === count - 1}
            onClick={() => onMove(index, index + 1)}
          >
            <ArrowDown className="h-3.5 w-3.5" />
          </Button>
          <Switch
            aria-label={`Use ${provider.name}`}
            checked={provider.enabled}
            disabled={toggling}
            onCheckedChange={(enabled) => {
              setTestMsg(null);
              onToggle(enabled);
            }}
          />
        </div>
      </div>
      {!hasFields && result && (
        <div className={cn("pt-1", indent)}>{result}</div>
      )}
      {hasFields && (
        <Disclosure
          open={open}
          onToggle={(event) => setOpen(event.currentTarget.open)}
          label="Credentials"
          summaryClassName={cn("px-0 py-1", indent)}
        >
          <div className={cn("flex flex-col gap-3 pb-2 pt-1", indent)}>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {provider.credentialFields.map((cf) => (
                <SettingsInput
                  key={cf.key}
                  label={cf.label}
                  id={`provider-${provider.id}-${cf.key}`}
                  type="password"
                  autoComplete="off"
                  disabled={test.isPending || credentials.pending}
                  value={creds[cf.key] ?? ""}
                  onChange={(e) => {
                    const next = e.target.value;
                    setCredentials((prev) => ({
                      ...prev,
                      [cf.key]: next,
                    }));
                  }}
                  onBlur={onBlur(cf.key)}
                  error={
                    (touched[cf.key] || revealed || credentials.dirty) &&
                    provider.requiresCredentials &&
                    !creds[cf.key]?.trim() &&
                    `Enter the ${cf.label}.`
                  }
                />
              ))}
            </div>
            {provider.helpUrl && (
              <HelpLink href={provider.helpUrl}>
                How to get {provider.name} credentials
              </HelpLink>
            )}
            <div className="flex flex-wrap items-center gap-3">
              {testButton}
              {testBlocked && (
                <p
                  id={`provider-${provider.id}-test-hint`}
                  className="text-sm text-muted"
                >
                  {testBlocked}
                </p>
              )}
            </div>
            {result}
          </div>
        </Disclosure>
      )}
    </Item>
  );
}

/** Tag list editor for a source's banned tags. Enter adds a tag; comma-separated input adds several at once. */
function BannedTagsEditor({
  id,
  label,
  hint,
  value,
  onChange,
  draft,
  setDraft,
}: {
  id: string;
  label: string;
  hint: string;
  value: string[];
  onChange: (tags: string[]) => void;
  draft: string;
  setDraft: (value: string) => void;
}) {
  const addTag = () => {
    const next = appendTags(value, draft);
    if (next.length === value.length && !/[^,\s"]/.test(draft)) return;
    onChange(next);
    setDraft("");
  };
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id}>{label}</Label>
      <p id={`${id}-hint`} className="text-sm text-muted">
        {hint}
      </p>
      {value.length > 0 && (
        <ul
          aria-label={`${label} list`}
          className="flex flex-wrap gap-1.5 py-1"
        >
          {value.map((tag) => (
            <li
              key={tag}
              className="inline-flex items-center gap-1 rounded-full border border-border-2 bg-surface-2 pl-3 pr-1 text-xs font-medium text-foreground"
            >
              {tag}
              <button
                type="button"
                onClick={() =>
                  onChange(value.filter((listedTag) => listedTag !== tag))
                }
                className="ui-button-icon flex h-7 w-7 items-center justify-center rounded-full text-muted hover:bg-border/60 hover:text-foreground"
                aria-label={`Remove ${tag}`}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <InputGroup
        search={false}
        onClear={draft ? () => setDraft("") : undefined}
        clearLabel="Clear tag entry"
      >
        <Input
          id={id}
          aria-describedby={`${id}-hint`}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              addTag();
            }
          }}
          placeholder="Tag names"
          className="min-w-0 flex-1"
        />
        <Button
          size="sm"
          variant="outline"
          className="shrink-0"
          onClick={addTag}
          disabled={!draft.trim()}
        >
          <Plus className="h-3.5 w-3.5" /> Add
        </Button>
      </InputGroup>
    </div>
  );
}

/**
 * Saves these downloader fields; the server keeps the rest. Only they are
 * written to the cache, since another card's reply may already have landed.
 */
async function saveDownloaderFields(
  qc: QueryClient,
  patch: Partial<DownloaderSettings>
) {
  const { settings } = await saveDownloaderSettings(patch);
  const saved = Object.fromEntries(
    Object.entries(settings).filter(([field]) => field in patch)
  );
  qc.setQueryData<DownloaderSettings>(
    ["downloader-settings"],
    (current) => current && { ...current, ...saved }
  );
  return settings;
}

/** Adds comma-separated input to a tag list, skipping tags it already has. */
const appendTags = (tags: string[], input: string) =>
  distinctNames([
    ...tags,
    ...input.split(",").map((tag) => tag.trim().replace(/^"+|"+$/g, "")),
  ]);

function DownloadSection({
  title,
  value,
  children,
}: {
  title: React.ReactNode;
  value: string;
  children: React.ReactNode;
}) {
  return (
    <Accordion.Item value={value} className="border-t border-border py-2">
      <Accordion.Header>
        <Accordion.Trigger className="group flex min-h-11 w-full items-center justify-between gap-3 rounded-lg text-left text-sm font-medium hover:text-primary">
          {title}
          <ExpandSection
            aria-hidden
            className="size-4 shrink-0 transition-transform group-data-[state=open]:rotate-180"
          />
        </Accordion.Trigger>
      </Accordion.Header>
      <Accordion.Content>{children}</Accordion.Content>
    </Accordion.Item>
  );
}
const BANNED_TAG_SOURCES = [
  {
    key: "nhentaiBannedTags",
    inputKey: "nhentaiTagInput",
    id: "nhentai-banned-tags",
    label: "nHentai banned tags",
    hint: "Galleries with any of these tags never appear in nHentai searches. Separate tags with commas.",
  },
  {
    key: "hitomiBannedTags",
    inputKey: "hitomiTagInput",
    id: "hitomi-banned-tags",
    label: "Hitomi banned tags",
    hint: "Galleries with any of these tags never appear in Hitomi searches or recommendations. A plain name matches anywhere; a namespace prefix such as artist:foo limits the ban to that namespace. Separate tags with commas.",
  },
  {
    key: "ehentaiBannedTags",
    inputKey: "ehentaiTagInput",
    id: "ehentai-banned-tags",
    label: "E-Hentai / ExHentai banned tags",
    hint: "Galleries with any of these tags never appear in E-Hentai or ExHentai searches and downloads. Separate tags with commas.",
  },
] as const;

const PERFORMANCE_FIELDS = [
  {
    key: "maxConcurrentDownloads",
    id: "download-concurrency",
    label: "Downloads at once",
    hint: "Galleries downloading at the same time, 1–10.",
    min: 1,
    max: 10,
    integer: true,
  },
  {
    key: "maxImageConcurrency",
    id: "image-concurrency",
    label: "Images per gallery at once",
    hint: "Images fetched in parallel for one gallery, 1–20.",
    min: 1,
    max: 20,
    integer: true,
  },
  {
    key: "requestDelayMs",
    id: "request-delay",
    label: "Delay between requests (ms)",
    hint: "0–60,000. Higher is gentler on the source sites.",
    min: 0,
    max: 60000,
    integer: false,
  },
] as const;

const performanceError = (
  draft: DownloadDraft,
  { key, min, max, integer }: (typeof PERFORMANCE_FIELDS)[number]
) => numberError(draft[key], min, max, integer);

type SavedDownloaderSettings = Omit<
  DownloaderSettings,
  "libraryPathMappings" | "nhentaiApiKey"
>;
type DownloadDraft = Omit<
  SavedDownloaderSettings,
  "maxConcurrentDownloads" | "maxImageConcurrency" | "requestDelayMs"
> & {
  maxConcurrentDownloads: number | "";
  maxImageConcurrency: number | "";
  requestDelayMs: number | "";
  nhentaiTagInput: string;
  hitomiTagInput: string;
  ehentaiTagInput: string;
};

const toDraft = (settings: DownloaderSettings): DownloadDraft => {
  // Another card saves the mappings; sending them here would undo its save.
  const {
    libraryPathMappings: _mappings,
    nhentaiApiKey: _key,
    ...rest
  } = settings;
  return {
    ...rest,
    nhentaiTagInput: "",
    hitomiTagInput: "",
    ehentaiTagInput: "",
  };
};

const DownloaderSettingsCard = React.memo(function DownloaderSettingsCard() {
  const qc = useQueryClient();
  const dl = useQuery({
    queryKey: ["downloader-settings"],
    queryFn: downloaderSettings,
    staleTime: QUERY_STALE_TIME.CONFIG,
  });
  const source = React.useMemo(
    () => (dl.data ? toDraft(dl.data) : undefined),
    [dl.data]
  );
  const revealRequests = React.useContext(RevealContext);
  const revealed = revealRequests.has("downloader");
  const { touched, onBlur } = useFieldTouched();
  const downloader = useSettingsDraft({
    id: "downloader",
    label: "Downloads",
    initial: null,
    source,
    valid: (value) =>
      Boolean(
        value &&
        (!value.downloadDirectory.trim() ||
          !folderError(value.downloadDirectory)) &&
        !PERFORMANCE_FIELDS.some((field) => performanceError(value, field))
      ),
    save: async (value) => {
      if (!value) throw new Error("Downloader settings have not loaded.");
      const { nhentaiTagInput, hitomiTagInput, ehentaiTagInput, ...settings } =
        value;
      const saved = await saveDownloaderFields(qc, {
        ...settings,
        downloadDirectory: settings.downloadDirectory.trim(),
        maxConcurrentDownloads: Number(settings.maxConcurrentDownloads),
        maxImageConcurrency: Number(settings.maxImageConcurrency),
        requestDelayMs: Number(settings.requestDelayMs),
        nhentaiBannedTags: appendTags(
          settings.nhentaiBannedTags,
          nhentaiTagInput
        ),
        hitomiBannedTags: appendTags(settings.hitomiBannedTags, hitomiTagInput),
        ehentaiBannedTags: appendTags(
          settings.ehentaiBannedTags,
          ehentaiTagInput
        ),
      });
      return toDraft(saved);
    },
  });
  const dlSettings = downloader.value;
  const setDlSettings = downloader.setValue;
  const setField = <Key extends keyof DownloadDraft>(
    key: Key,
    next: DownloadDraft[Key]
  ) =>
    setDlSettings((current) =>
      current ? { ...current, [key]: next } : current
    );
  const [advancedOpen, setAdvancedOpen] = React.useState(false);
  const [exclusionsOpen, setExclusionsOpen] = React.useState(false);
  // A field shows its error once the user changed it, left it, or tried to save.
  const changed = (key: keyof DownloadDraft) =>
    Boolean(source && dlSettings && dlSettings[key] !== source[key]);
  const showError = (key: keyof DownloadDraft) =>
    touched[key] || revealed || changed(key);
  const advancedInvalid = Boolean(
    dlSettings &&
    PERFORMANCE_FIELDS.some((field) => performanceError(dlSettings, field))
  );
  // Invalid advanced fields open the section once, then it can be closed again.
  const advancedCheckChanged = useDepsChanged([
    advancedInvalid,
    revealRequests,
    downloader.dirty,
  ]);
  if (
    advancedCheckChanged &&
    advancedInvalid &&
    (revealed || downloader.dirty) &&
    !advancedOpen
  )
    setAdvancedOpen(true);

  if (dl.isError)
    return (
      <Card>
        <ErrorState
          title="Could not load download settings"
          description={errorMessage(dl.error)}
          onRetry={() => void dl.refetch()}
        />
      </Card>
    );
  if (!dlSettings)
    return (
      <Card>
        <SectionHeader
          icon={<Download className="h-4 w-4" />}
          title="Doujinshi downloads"
        />
        <CardContent className="flex items-center gap-2 text-muted">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading…
        </CardContent>
      </Card>
    );

  const folderMissing = !dlSettings.downloadDirectory.trim();
  const folderProblem = folderMissing
    ? ""
    : folderError(dlSettings.downloadDirectory);
  const tagCount =
    dlSettings.nhentaiBannedTags.length +
    dlSettings.hitomiBannedTags.length +
    dlSettings.ehentaiBannedTags.length;
  const perf = `${dlSettings.maxConcurrentDownloads || "–"} at once · ${dlSettings.maxImageConcurrency || "–"} images per gallery · ${dlSettings.requestDelayMs === "" ? "–" : dlSettings.requestDelayMs} ms between requests`;

  return (
    <Card id="downloader" className="scroll-mt-16">
      <SectionHeader
        icon={<Download className="h-4 w-4" />}
        title="Doujinshi downloads"
      >
        <SectionStatus draft={downloader} label="download" />
      </SectionHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <Label htmlFor="download-directory">Output folder</Label>
          <SettingsInput
            id="download-directory"
            spellCheck={false}
            value={dlSettings.downloadDirectory}
            onChange={(e) => setField("downloadDirectory", e.target.value)}
            onBlur={onBlur("downloadDirectory")}
            placeholder="e.g. /downloads"
            error={showError("downloadDirectory") && folderProblem}
            hint="Absolute path as seen by H-Tosho, including inside Docker. Choose a Kavita library folder to have new downloads picked up automatically."
          />
          {folderMissing && (
            <p className="flex items-start gap-1.5 text-sm text-warning">
              <AlertTriangle
                aria-hidden="true"
                className="mt-0.5 h-4 w-4 shrink-0"
              />
              Not set. Downloads cannot start until you choose an output folder.
            </p>
          )}
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="download-format">Output format</Label>
          <Select
            id="download-format"
            value={dlSettings.format}
            onChange={(e) =>
              setField("format", e.target.value === "folder" ? "folder" : "cbz")
            }
          >
            <option value="cbz">CBZ archive (recommended)</option>
            <option value="folder">Image folder</option>
          </Select>
        </div>
        <p className="break-words text-sm text-muted">
          Downloads saved into a shared Kavita library are imported and matched
          in the background. Review the matches on Home before applying
          metadata.
        </p>
        <Accordion.Root
          type="multiple"
          value={[
            ...(exclusionsOpen ? ["tags"] : []),
            ...(advancedOpen ? ["performance"] : []),
          ]}
          onValueChange={(values) => {
            setExclusionsOpen(values.includes("tags"));
            setAdvancedOpen(values.includes("performance"));
          }}
        >
          <DownloadSection
            value="tags"
            title={
              <span>
                Content exclusions{" "}
                <span className="font-normal text-muted">
                  ·{" "}
                  {tagCount === 0
                    ? "none"
                    : `${tagCount} banned ${tagCount === 1 ? "tag" : "tags"}`}
                </span>
              </span>
            }
          >
            <div className="flex flex-col gap-4 pt-3">
              {BANNED_TAG_SOURCES.map(({ key, inputKey, ...field }) => (
                <BannedTagsEditor
                  key={key}
                  {...field}
                  value={dlSettings[key]}
                  onChange={(tags) => setField(key, tags)}
                  draft={dlSettings[inputKey]}
                  setDraft={(input) => setField(inputKey, input)}
                />
              ))}
            </div>
          </DownloadSection>
          <DownloadSection
            value="performance"
            title={
              <span>
                Performance{" "}
                <span
                  className={cn(
                    "font-normal",
                    advancedInvalid ? "text-danger" : "text-muted"
                  )}
                >
                  · {advancedInvalid ? "needs a fix" : perf}
                </span>
              </span>
            }
          >
            <div className="grid grid-cols-1 gap-3 pt-3 sm:grid-cols-3">
              {PERFORMANCE_FIELDS.map((field) => (
                <SettingsInput
                  key={field.key}
                  label={field.label}
                  id={field.id}
                  type="number"
                  inputMode="numeric"
                  min={field.min}
                  max={field.max}
                  step={field.integer ? undefined : "any"}
                  value={dlSettings[field.key]}
                  onChange={(e) =>
                    setField(
                      field.key,
                      e.target.value === "" ? "" : Number(e.target.value)
                    )
                  }
                  onBlur={onBlur(field.key)}
                  hint={field.hint}
                  error={
                    showError(field.key) && performanceError(dlSettings, field)
                  }
                />
              ))}
            </div>
          </DownloadSection>
        </Accordion.Root>
      </CardContent>
    </Card>
  );
});

const NhentaiCard = React.memo(function NhentaiCard() {
  const qc = useQueryClient();
  const dl = useQuery({
    queryKey: ["downloader-settings"],
    queryFn: downloaderSettings,
    staleTime: QUERY_STALE_TIME.CONFIG,
  });
  const key = useSettingsDraft({
    id: "nhentai-api-key",
    label: "nHentai API key",
    initial: "",
    source: dl.data?.nhentaiApiKey,
    save: async (value) =>
      (await saveDownloaderFields(qc, { nhentaiApiKey: value.trim() }))
        .nhentaiApiKey,
  });
  return (
    <Card id="nhentai" className="scroll-mt-16">
      <SectionHeader icon={<Key className="h-4 w-4" />} title="nHentai">
        <SectionStatus draft={key} label="nHentai" />
      </SectionHeader>
      <CardContent className="flex flex-col gap-1">
        {dl.isError ? (
          <ErrorState
            title="Could not load the nHentai settings"
            description={errorMessage(dl.error)}
            onRetry={() => void dl.refetch()}
          />
        ) : (
          <>
            <Label htmlFor="nhentai-api-key">API key (optional)</Label>
            <SettingsInput
              id="nhentai-api-key"
              type="password"
              autoComplete="off"
              disabled={!dl.data || key.pending}
              value={key.value}
              onChange={(e) => key.setValue(e.target.value)}
              placeholder="No key"
              hint="A key from nhentai.net raises its API rate limits. Leave blank to use the NHENTAI_API_KEY environment variable, if set."
            />
          </>
        )}
      </CardContent>
    </Card>
  );
});

/** Cookies are write-only, so a draft starts without them. */
const blankDraft = (site: EhentaiSite, revision: number): EhDraft => ({
  site,
  memberId: "",
  passHash: "",
  igneous: "",
  revision,
});

/** The session a draft's cookies describe; undefined while both are blank. */
function sessionOf(draft: EhDraft): EhentaiSessionInput | undefined {
  const member = draft.memberId.trim();
  const hash = draft.passHash.trim();
  const igneous = draft.igneous.trim();
  if (!member && !hash) return undefined;
  return {
    ipb_member_id: member,
    ipb_pass_hash: hash,
    ...(igneous ? { igneous } : {}),
  };
}

const hasPartialCookies = (draft: EhDraft) =>
  !draft.memberId.trim() !== !draft.passHash.trim();

const EhentaiAccountCard = React.memo(function EhentaiAccountCard() {
  const qc = useQueryClient();
  const account = useEhentaiAccount();
  const view = account.data;
  const revealed = useRevealed("ehentai-account");
  // A blank cookie field means "keep the stored session" once an account exists.
  const source = React.useMemo<EhDraft | undefined>(
    () => (view ? blankDraft(view.site, view.revision) : undefined),
    [view]
  );
  const draft = useSettingsDraft({
    id: "ehentai-account",
    label: "E-Hentai account",
    initial: blankDraft("e-hentai", 0),
    source,
    valid: (value) => !hasPartialCookies(value),
    save: async (value) => {
      const session = sessionOf(value);
      try {
        const next = await saveEhentaiAccount({
          site: value.site,
          expectedRevision: value.revision,
          ...(session ? { session } : {}),
        });
        qc.setQueryData(queryKeys.ehentaiAccount(), next);
        return blankDraft(next.site, next.revision);
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          const { data } = await account.refetch();
          if (data)
            draft.setValue((current) => ({
              ...current,
              revision: data.revision,
            }));
          throw new Error(CHANGED_ELSEWHERE, { cause: error });
        }
        throw error;
      }
    },
  });
  const [removeOpen, setRemoveOpen] = React.useState(false);
  const [removeError, setRemoveError] = React.useState("");
  const [connectOpen, setConnectOpen] = React.useState(false);
  const draftSession = sessionOf(draft.value);
  const partialCookies = hasPartialCookies(draft.value);
  // Half a cookie pair opens the connect form once, then it can be closed again.
  const cookiesCheckChanged = useDepsChanged([
    partialCookies,
    draft.dirty,
    revealed,
  ]);
  if (
    cookiesCheckChanged &&
    partialCookies &&
    (draft.dirty || revealed) &&
    !connectOpen
  )
    setConnectOpen(true);
  const [testResult, setTestResult] = React.useState<Awaited<
    ReturnType<typeof testEhentaiAccount>
  > | null>(null);
  const test = useMutation({
    mutationFn: () =>
      draftSession
        ? testEhentaiAccount("draft", draftSession)
        : testEhentaiAccount("saved"),
    onSuccess: (result) => {
      // A saved-account result is what the account view now reports: apply it
      // to the cache instead of fetching the account again. A draft result is
      // shown on its own and leaves the saved view untouched.
      if (result.saved) {
        qc.setQueryData<EhentaiAccountView>(
          queryKeys.ehentaiAccount(),
          (current) =>
            current
              ? {
                  ...current,
                  eHentai: result.eHentai,
                  exHentai: result.exHentai,
                }
              : current
        );
        setTestResult(null);
      } else setTestResult(result);
    },
    onError: (error) => {
      const testedAt = new Date().toISOString();
      const unavailable = {
        state: "unavailable" as const,
        testedAt,
        message: errorMessage(error),
      };
      setTestResult({
        eHentai: unavailable,
        exHentai: unavailable,
        testedAt,
        saved: false,
      });
    },
  });
  const remove = useMutation({
    mutationFn: () =>
      removeEhentaiAccount(view?.revision ?? draft.value.revision),
    onSuccess: (next) => {
      qc.setQueryData(queryKeys.ehentaiAccount(), next);
      setRemoveOpen(false);
      setRemoveError("");
      setTestResult(null);
      toast({
        tone: "info",
        title: "E-Hentai account removed",
        description:
          "E-Hentai/ExHentai is no longer a download source until you save an account again.",
      });
    },
    onError: (error) => {
      if (error instanceof ApiError && error.status === 409) {
        void account.refetch();
        setRemoveError("The account changed in another tab.");
      } else setRemoveError(errorMessage(error));
      setRemoveOpen(false);
    },
  });

  if (account.isError)
    return (
      <Card>
        <ErrorState
          title="Could not load the E-Hentai account"
          description={errorMessage(account.error)}
          onRetry={() => void account.refetch()}
        />
      </Card>
    );
  if (!view)
    return (
      <Card>
        <SectionHeader
          icon={<KeyRound className="h-4 w-4" />}
          title="E-Hentai account"
        />
        <CardContent className="flex items-center gap-2 text-muted">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading…
        </CardContent>
      </Card>
    );

  const setDraft = draft.setValue;
  const accessRows: { label: string; access: EhentaiSiteAccess }[] = [
    {
      label: "e-hentai.org (public site)",
      access: testResult ? testResult.eHentai : view.eHentai,
    },
    {
      label: "exhentai.org (ExHentai)",
      access: testResult ? testResult.exHentai : view.exHentai,
    },
  ];
  // Only the empty half of a pair is wrong; copy depends on whether a session already exists.
  const showPairErrors = partialCookies && (draft.dirty || revealed);
  const pairError = (name: string) =>
    view.configured
      ? `Enter ${name} too, or clear both cookies to keep the saved session.`
      : `Enter ${name} too. Both cookies are needed to connect.`;
  const memberError =
    showPairErrors && !draft.value.memberId.trim()
      ? pairError("ipb_member_id")
      : undefined;
  const hashError =
    showPairErrors && !draft.value.passHash.trim()
      ? pairError("ipb_pass_hash")
      : undefined;
  const cookieInput = {
    type: "password",
    autoComplete: "off",
    spellCheck: false,
    disabled: draft.pending,
  };
  const savedPlaceholder = "Saved. Enter a value to replace it";
  const form = (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <Label htmlFor="ehentai-site">Site</Label>
        <Select
          id="ehentai-site"
          aria-describedby="ehentai-site-hint"
          value={draft.value.site}
          onChange={(e) => {
            const site = e.target.value;
            if (isEhentaiSite(site))
              setDraft((current) => ({ ...current, site }));
          }}
          disabled={draft.pending}
        >
          <option value="e-hentai">E-Hentai (e-hentai.org)</option>
          <option value="exhentai">
            ExHentai (exhentai.org, requires ExHentai access)
          </option>
        </Select>
        <p id="ehentai-site-hint" className="text-sm text-muted">
          Searches, previews and downloads use this site. Changing it does not
          rewrite downloads already in the queue.
        </p>
      </div>
      <div className="flex flex-col gap-1">
        <h3 className="text-sm font-medium">Where to find the cookies</h3>
        <ol className="flex list-decimal flex-col gap-1 pl-5 text-sm text-muted">
          <li>Sign in at e-hentai.org (or exhentai.org) in your browser.</li>
          <li>
            Open the developer tools (F12), then Application → Cookies in Chrome
            or Edge, or Storage → Cookies in Firefox.
          </li>
          <li>
            Select the site and copy the values of{" "}
            <span className="font-mono text-foreground">ipb_member_id</span> and{" "}
            <span className="font-mono text-foreground">ipb_pass_hash</span>,
            plus <span className="font-mono text-foreground">igneous</span> if
            it is listed.
          </li>
        </ol>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <SettingsInput
          label={
            <>
              Member ID{" "}
              <span className="font-mono text-xs font-normal text-muted">
                ipb_member_id
              </span>
            </>
          }
          id="ehentai-member-id"
          {...cookieInput}
          value={draft.value.memberId}
          onChange={(e) =>
            setDraft((current) => ({ ...current, memberId: e.target.value }))
          }
          placeholder={view.configured ? savedPlaceholder : undefined}
          error={memberError}
        />
        <SettingsInput
          label={
            <>
              Pass hash{" "}
              <span className="font-mono text-xs font-normal text-muted">
                ipb_pass_hash
              </span>
            </>
          }
          id="ehentai-pass-hash"
          {...cookieInput}
          value={draft.value.passHash}
          onChange={(e) =>
            setDraft((current) => ({ ...current, passHash: e.target.value }))
          }
          placeholder={view.configured ? savedPlaceholder : undefined}
          error={hashError}
        />
        <SettingsInput
          label={
            <>
              igneous{" "}
              <span className="text-xs font-normal text-muted">(optional)</span>
            </>
          }
          wrapperClassName="sm:col-span-2"
          id="ehentai-igneous"
          {...cookieInput}
          value={draft.value.igneous}
          onChange={(e) =>
            setDraft((current) => ({ ...current, igneous: e.target.value }))
          }
          placeholder={view.hasIgneous ? savedPlaceholder : undefined}
          hint="Only some ExHentai sessions have this cookie. Leave blank if yours does not."
        />
      </div>
      <div className="flex flex-col gap-2 border-t border-border pt-3">
        <div className="flex flex-wrap items-center gap-3">
          <h3 className="text-sm font-medium">Access check</h3>
          <span className="flex-1" />
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setTestResult(null);
              test.mutate();
            }}
            disabled={
              test.isPending ||
              draft.pending ||
              (!view.configured && !draftSession) ||
              partialCookies
            }
          >
            {test.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : null}{" "}
            {draftSession ? "Test entered cookies" : "Test saved account"}
          </Button>
        </div>
        {draftSession && (
          <p className="text-sm text-muted">
            Testing entered cookies never saves or changes the saved account.
          </p>
        )}
        <ul className="flex flex-col gap-1.5">
          {accessRows.map(({ label, access }) => (
            <li
              key={label}
              className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm"
            >
              <span className="min-w-0 flex-1 break-words">{label}</span>
              <Badge
                tone={
                  access.state === "verified"
                    ? "success"
                    : access.state === "untested"
                      ? "muted"
                      : access.state === "denied" ||
                          access.state === "unavailable"
                        ? "danger"
                        : "warning"
                }
              >
                {capitalize(access.state.replace(/-/g, " "))}
              </Badge>
              {access.testedAt && (
                <span className="text-xs text-muted">
                  checked {timeAgo(access.testedAt)}
                </span>
              )}
            </li>
          ))}
        </ul>
        {accessRows.some(({ access }) => access.message) && (
          <p
            role={
              accessRows.every(({ access }) => access.state === "verified")
                ? "status"
                : "alert"
            }
            className="break-words text-sm text-muted"
          >
            {accessRows
              .filter(({ access }) => access.message)
              .map(({ label, access }) => `${label}: ${access.message}`)
              .join(" · ")}
          </p>
        )}
      </div>
    </div>
  );
  return (
    <Card id="ehentai-account" className="scroll-mt-16">
      <SectionHeader
        icon={<KeyRound className="h-4 w-4" />}
        title="E-Hentai account"
      >
        <SectionStatus draft={draft} label="E-Hentai account" />
        <Badge tone={view.configured ? "success" : "muted"}>
          {view.configured ? "Connected" : "Not connected"}
        </Badge>
      </SectionHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="break-words text-sm text-muted">
          Connect your own E-Hentai or ExHentai account to search and download
          from that site. Cookies stay encrypted on this server and are never
          sent to the browser.
        </p>
        {view.sessionError && (
          <Notice
            tone="danger"
            title="The saved account cannot be read on this server."
          >
            {sentence(view.sessionError)} Save the cookies again to restore the
            account.
          </Notice>
        )}
        {view.configured ? (
          form
        ) : (
          <Disclosure
            label="Connect an account"
            open={connectOpen}
            onToggle={(event) => setConnectOpen(event.currentTarget.open)}
            className="border-t border-border pt-2"
            summaryClassName="px-0 text-foreground"
          >
            <div className="pt-2">{form}</div>
          </Disclosure>
        )}
        {removeError && (
          <p role="alert" className="break-words text-sm text-danger">
            Could not remove the account. {sentence(removeError)} Try again.
          </p>
        )}
        {view.configured && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
            <p className="break-words text-sm text-muted">
              Removing the account keeps downloaded galleries in the library and
              queue.
            </p>
            <Button
              size="sm"
              variant="outline"
              className="text-danger"
              onClick={() => setRemoveOpen(true)}
              disabled={remove.isPending || draft.pending}
            >
              {remove.isPending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : null}{" "}
              Remove account
            </Button>
          </div>
        )}
      </CardContent>
      <ConfirmDialog
        open={removeOpen}
        title="Remove E-Hentai account?"
        description="The stored cookies are deleted from this server. Searches and new downloads from E-Hentai/ExHentai stop until you save an account again; queued downloads keep their saved origin."
        confirmLabel="Remove account"
        danger
        pending={remove.isPending}
        onConfirm={() => {
          setRemoveError("");
          remove.mutate();
        }}
        onOpenChange={setRemoveOpen}
      />
    </Card>
  );
});

const NotificationsCard = React.memo(function NotificationsCard({
  saved,
  refetch,
}: {
  saved: Notif;
  /** Reads the settings again and gives the saved revision. */
  refetch: () => Promise<number | undefined>;
}) {
  const qc = useQueryClient();
  const revealed = useRevealed("notifications");
  const [notifMsg, setNotifMsg] = React.useState<{ discord: string } | null>(
    null
  );
  const notifications = useSettingsDraft({
    id: "notifications",
    label: "Notifications",
    initial: DEFAULT_NOTIFICATION_DRAFT,
    source: saved,
    onDiscard: () => setNotifMsg(null),
    valid: (value) =>
      !value.discord.enabled || !httpUrlError(value.discord.webhookUrl, true),
    save: async (value) => {
      let result;
      try {
        result = await saveNotifications(value);
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          const revision = await refetch();
          if (revision !== undefined)
            notifications.setValue((current) => ({ ...current, revision }));
          throw new Error(CHANGED_ELSEWHERE, { cause: error });
        }
        throw error;
      }
      patchSettings(qc, { notifications: result.notifications });
      return result.notifications;
    },
  });
  const notif = notifications.value;
  const notifTouched = useFieldTouched();
  // A test result describes the settings it ran with, so an edit clears it.
  const setNotif = clearingSetter(notifications.setValue, () =>
    setNotifMsg(null)
  );
  const testNotif = useMutation({
    mutationFn: () => testNotifications(notif),
    onSuccess: (r) => setNotifMsg(r),
    onError: (error) =>
      setNotifMsg({
        discord: `Could not send a test notification. ${sentence(errorMessage(error))} Try again.`,
      }),
  });
  return (
    <Card id="notifications" className="scroll-mt-16">
      <SectionHeader icon={<Bell className="h-4 w-4" />} title="Notifications">
        <SectionStatus draft={notifications} label="notification" />
      </SectionHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor="discord-webhook">Discord webhook</Label>
            <Switch
              aria-label="Enable Discord notifications"
              disabled={testNotif.isPending || notifications.pending}
              checked={notif.discord.enabled}
              onCheckedChange={(c) =>
                setNotif((n) => ({
                  ...n,
                  discord: { ...n.discord, enabled: c },
                }))
              }
            />
          </div>
          <SettingsInput
            id="discord-webhook"
            type="url"
            spellCheck={false}
            disabled={testNotif.isPending || notifications.pending}
            value={notif.discord.webhookUrl}
            onChange={(e) =>
              setNotif((n) => ({
                ...n,
                discord: { ...n.discord, webhookUrl: e.target.value },
              }))
            }
            onBlur={notifTouched.onBlur("webhook")}
            placeholder="https://discord.com/api/webhooks/…"
            hint="Turn on Discord and paste a webhook URL from your server's channel settings."
            error={
              notif.discord.enabled &&
              (notifTouched.touched.webhook || revealed) &&
              httpUrlError(notif.discord.webhookUrl, true)
            }
          />
          <div className="flex flex-wrap items-center gap-3 pt-1">
            <Button
              size="sm"
              variant="outline"
              onClick={() => testNotif.mutate()}
              disabled={
                testNotif.isPending ||
                notifications.pending ||
                !notif.discord.enabled ||
                !notifications.valid
              }
            >
              {testNotif.isPending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : null}{" "}
              Send test notification
            </Button>
            <p className="text-sm text-muted">
              {notif.discord.enabled
                ? "Uses the values above without saving them."
                : "Turn on Discord to send a test."}
            </p>
          </div>
        </div>
        {notifMsg && (
          <p
            role={notifMsg.discord === "ok" ? "status" : "alert"}
            className={cn(
              "flex min-w-0 items-start gap-1.5 break-words text-sm",
              notifMsg.discord === "ok" ? "text-success" : "text-danger"
            )}
          >
            {notifMsg.discord === "ok" ? (
              <CheckCircle2
                aria-hidden="true"
                className="mt-0.5 h-4 w-4 shrink-0"
              />
            ) : (
              <XCircle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
            )}
            {notifMsg.discord === "ok"
              ? "Test notification sent to Discord."
              : `Discord test failed: ${sentence(notifMsg.discord)}`}
          </p>
        )}
      </CardContent>
    </Card>
  );
});

export function Settings() {
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const settings = useQuery({
    queryKey: ["settings"],
    queryFn: fetchSettings,
    staleTime: QUERY_STALE_TIME.CONFIG,
  });
  const s = settings.data;
  const [revealed, setRevealed] = React.useState<ReadonlySet<string>>(
    () => new Set()
  );

  const galleries = useAuth().doujinFeatures === "on";
  const tabs = galleries
    ? SETTINGS_TABS
    : SETTINGS_TABS.filter((item) => item.id !== "downloads");
  const requestedTab = searchParams.get("tab") ?? "";
  const tab: SettingsTab =
    tabs.find((item) => item.id === requestedTab)?.id ?? "kavita";
  const mounted = useVisitedTabs(tab);
  const setTab = React.useCallback(
    (next: SettingsTab) =>
      setSearchParams((previous) => {
        const params = new URLSearchParams(previous);
        params.set("tab", next);
        return params;
      }),
    [setSearchParams]
  );
  // Some sections render only once settings load, so look again then.
  const settingsLoaded = Boolean(s);
  React.useEffect(() => {
    if (!location.hash) return undefined;
    const id = decodeURIComponent(location.hash.slice(1));
    return onceVisible(
      () => document.getElementById(id),
      (section) => {
        section.scrollIntoView({ block: "start" });
        const field = section.querySelector<HTMLElement>(
          "input:not([disabled]),select:not([disabled]),button:not([disabled])"
        );
        if (!field) section.tabIndex = -1;
        (field ?? section).focus({ preventScroll: true });
      }
    );
  }, [settingsLoaded, location.key, location.hash, tab]);

  const cancelJump = React.useRef<() => void>(undefined);
  React.useEffect(() => () => cancelJump.current?.(), []);
  /** Reveal every invalid field in these sections and take the user to the first one. */
  const showSections = React.useCallback(
    (ids: string[]) => {
      if (!ids.length) return;
      setRevealed((current) => new Set([...current, ...ids]));
      const { tab: target, section } = draftLocation(ids[0]);
      setTab(target);
      cancelJump.current?.();
      cancelJump.current = onceVisible(
        () => document.getElementById(section),
        (element) => {
          const field = element.querySelector<HTMLElement>(
            '[aria-invalid="true"]'
          );
          (field ?? element).scrollIntoView({ block: "center" });
          field?.focus({ preventScroll: true });
        }
      );
    },
    [setTab]
  );

  const { refetch: refetchSettings } = settings;
  const refetchNotifications = React.useCallback(
    async () => (await refetchSettings()).data?.notifications.revision,
    [refetchSettings]
  );
  const settingsError = errorMessage(settings.error);
  const renderSettingsCard = (
    render: (resolved: SettingsType) => React.ReactNode
  ) => {
    if (s) return render(s);
    if (settings.isError)
      return (
        <ErrorState
          title="Could not load settings"
          description={settingsError}
          onRetry={() => void settings.refetch()}
        />
      );
    return <Skeleton className="h-44 w-full rounded-xl" />;
  };

  return (
    <RevealContext.Provider value={revealed}>
      <NavigationGuard />
      <div className="flex max-w-5xl flex-col gap-4">
        <PageHeader
          icon={<SlidersHorizontal className="h-5 w-5" />}
          title="Settings"
        />
        <SettingsTabs
          items={tabs}
          tabOf={draftTab}
          value={tab}
          onChange={setTab}
          label="Settings sections"
          panelId="settings-panel"
          className="sticky top-0 z-10 self-start bg-background"
        />

        <TabPanel
          value={tab}
          tabOrder={SETTINGS_TAB_ORDER}
          id="settings-panel"
          role="tabpanel"
          aria-labelledby={`settings-panel-tab-${tab}`}
        >
          {mounted("kavita") && (
            <div hidden={tab !== "kavita"} className="flex flex-col gap-4">
              <KavitaConnectionCard />
              <KavitaLibraryFoldersCard />
              {renderSettingsCard((resolved) => (
                <AutoScanCard
                  hours={resolved.pollIntervalHours}
                  refreshDays={resolved.matchRefreshIntervalDays}
                />
              ))}
            </div>
          )}
          {mounted("sources") && (
            <div hidden={tab !== "sources"} className="flex flex-col gap-4">
              <DoujinFeaturesCard />
              {renderSettingsCard((resolved) => (
                <>
                  <MetadataProvidersCard savedOrder={resolved.priorities} />
                  <TitleLanguageCard saved={resolved.titleLanguage} />
                </>
              ))}
              {galleries && <EhentaiAccountCard />}
              {galleries && <NhentaiCard />}
            </div>
          )}
          {galleries && mounted("downloads") && (
            <div hidden={tab !== "downloads"} className="flex flex-col gap-4">
              <DownloaderSettingsCard />
            </div>
          )}
          {mounted("notifications") && (
            <div
              hidden={tab !== "notifications"}
              className="flex flex-col gap-4"
            >
              {renderSettingsCard((resolved) => (
                <NotificationsCard
                  saved={resolved.notifications}
                  refetch={refetchNotifications}
                />
              ))}
            </div>
          )}
          {mounted("account") && (
            <div hidden={tab !== "account"} className="flex flex-col gap-4">
              <AppearanceCard />
              {renderSettingsCard((resolved) => (
                <UsageDataCard enabled={resolved.sendUsageData} />
              ))}
              <React.Suspense
                fallback={<Skeleton className="h-40 w-full rounded-xl" />}
              >
                <AppUpdatesCard />
              </React.Suspense>
              <AccountSettingsCard />
            </div>
          )}
        </TabPanel>
        <SettingsSaveBar onShow={showSections} />
      </div>
    </RevealContext.Provider>
  );
}
