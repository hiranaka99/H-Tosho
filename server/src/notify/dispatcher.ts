import { getNotificationSettings } from "../services/settings.js";
import { getProvider } from "../providers/registry.js";
import { parseRetryAfterMs, sleep } from "../lib/http.js";
import { readField } from "../contracts/guards.js";

export interface EmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface Notification {
  title: string;
  /** Plain description line rendered above the fields. */
  description?: string;
  /** Structured embed fields; entries with empty values are dropped. */
  fields?: EmbedField[];
  coverUrl?: string;
  success: boolean;
}

const EMBED_COLOR_OK = 0x3ba55c;
const EMBED_COLOR_ERR = 0xc93636;
/** Discord embed limits — longer values are rejected by the API. */
const DISCORD_TITLE_MAX = 256;
const DISCORD_FIELD_NAME_MAX = 256;
const DISCORD_FIELD_VALUE_MAX = 1024;
const DISCORD_DESCRIPTION_MAX = 4096;
const DISCORD_FIELDS_MAX = 25;
const WEBHOOK_TIMEOUT_MS = 10_000;
/** How often one alert is sent again after Discord refuses it with a 429. */
const RATE_LIMIT_RETRIES = 3;
/** The longest delay a timer can hold; a longer one would fire at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}
/** Human-friendly provider name for an id ("mangadex" → "MangaDex"); unknown ids pass through. */
export function providerName(id: string): string {
  return getProvider(id)?.name ?? id;
}

/** Payload property names a Kavita sync can push, mapped to human labels for notifications. */
const PUSHED_FIELD_LABELS: Record<string, string> = {
  name: "Title",
  summary: "Summary",
  genres: "Genres",
  tags: "Tags",
  writers: "Writers",
  artists: "Artists",
  releaseYear: "Release year",
  language: "Language",
  publicationStatus: "Publication status",
  webLinks: "Web link",
  cover: "Cover",
};

/** "summary, tags, volumeCovers:3" → "Summary, Tags, 3 volume covers". */
export function formatPushedFields(pushed: string[]): string {
  return pushed
    .map((f) =>
      f.startsWith("volumeCovers:")
        ? `${f.slice("volumeCovers:".length)} volume covers`
        : (PUSHED_FIELD_LABELS[f] ?? f)
    )
    .join(", ");
}

export type NotificationOutcome =
  { status: "disabled" } | { status: "delivered"; receiptId: string | null };
export class NotificationFailure extends Error {
  readonly outcome: "failed" | "unknown";
  /** Set only when Discord refused the message with a 429: the wait it asked for. */
  readonly retryAfterMs?: number;

  constructor(
    message: string,
    outcome: "failed" | "unknown",
    retryAfterMs?: number
  ) {
    super(message);
    this.outcome = outcome;
    this.retryAfterMs = retryAfterMs;
  }
}
/**
 * Send one alert. A 429 means Discord did not take the message, so it is sent
 * again after the wait Discord asks for; no other failure is retried. Settings
 * are read again after each wait. Aborting `signal` ends a wait at once and
 * rejects with the abort reason, never a NotificationFailure.
 */
export async function notify(
  n: Notification,
  options: {
    expected?: { revision: number; destinationIdentity: string };
    signal?: AbortSignal;
    onRateLimit?: (waitMs: number) => void;
  } = {}
): Promise<NotificationOutcome> {
  for (let retries = 0; ; retries++) {
    try {
      return await notifyOnce(n, options.expected);
    } catch (error) {
      if (
        !(error instanceof NotificationFailure) ||
        error.retryAfterMs === undefined ||
        retries >= RATE_LIMIT_RETRIES
      )
        throw error;
      options.onRateLimit?.(error.retryAfterMs);
      await sleep(error.retryAfterMs, options.signal);
    }
  }
}

/** The Task log line for a wait reported through `onRateLimit`. */
export function describeRateLimit(waitMs: number): string {
  return `Discord asked H-Tosho to slow down; sending again in ${Math.ceil(waitMs / 1000)}s`;
}

async function notifyOnce(
  n: Notification,
  expected?: { revision: number; destinationIdentity: string }
): Promise<NotificationOutcome> {
  const settings = getNotificationSettings();
  if (!settings.discord.enabled || !settings.discord.webhookUrl)
    return { status: "disabled" };
  if (
    expected &&
    (settings.revision !== expected.revision ||
      settings.destinationIdentity !== expected.destinationIdentity)
  )
    throw new NotificationFailure(
      "Notification settings changed before sending.",
      "failed"
    );
  return {
    status: "delivered",
    receiptId: await sendDiscord(
      n,
      settings.discord.webhookUrl,
      expected !== undefined
    ),
  };
}

/** Most background sends that may wait behind a slow webhook before new ones are dropped. */
const BACKGROUND_MAX_PENDING = 100;
let backgroundChain: Promise<void> = Promise.resolve();
let backgroundPending = 0;

/**
 * Fire-and-forget delivery for best-effort notifications sent from inside job
 * work (and its library ownership). Sends run one at a time in order, so a
 * slow or rate-limited webhook paces itself without delaying the caller, and
 * alerts for matches already applied still go out after a Task is cancelled.
 * Failures are reported through onError and never reject.
 */
export function notifyInBackground(
  n: Notification,
  onError: (error: unknown) => void
): void {
  if (backgroundPending >= BACKGROUND_MAX_PENDING) {
    onError(
      new Error(
        "Too many notifications are waiting to send; this one was skipped"
      )
    );
    return;
  }
  backgroundPending++;
  backgroundChain = backgroundChain
    .then(() => notify(n))
    .then(
      () => undefined,
      (error: unknown) => {
        try {
          onError(error);
        } catch {
          /* reporting is best-effort */
        }
      }
    )
    .finally(() => {
      backgroundPending--;
    });
}

/** A network timeout can follow acceptance. It is ambiguous, never a safe automatic replay. */
async function postDiscord(
  webhookUrl: string,
  embed: Record<string, unknown>,
  acknowledged: boolean
): Promise<string | null> {
  let url: URL;
  try {
    url = new URL(webhookUrl);
  } catch {
    throw new NotificationFailure(
      "Invalid Discord webhook URL; no request was sent.",
      "failed"
    );
  }
  if (!["http:", "https:"].includes(url.protocol))
    throw new NotificationFailure(
      "Invalid Discord webhook protocol; no request was sent.",
      "failed"
    );
  if (acknowledged) url.searchParams.set("wait", "true");
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: "H-Tosho",
        allowed_mentions: { parse: [] },
        embeds: [embed],
      }),
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
  } catch {
    throw new NotificationFailure(
      "Discord acknowledgement unavailable; the message may have been accepted.",
      "unknown"
    );
  }
  if (!res.ok) {
    // The body is never read; cancelling it releases the connection.
    await res.body?.cancel().catch(() => {});
    // Never include remote response bodies or webhook credentials in persisted errors.
    throw new NotificationFailure(
      `Discord webhook HTTP ${res.status}`,
      "failed",
      res.status === 429
        ? Math.max(1_000, parseRetryAfterMs(res.headers, MAX_TIMER_MS) ?? 5_000)
        : undefined
    );
  }
  if (!acknowledged) return null;
  const receipt: unknown = await res.json().catch(() => null);
  const id = readField(receipt, "id");
  if (typeof id !== "string" || !id)
    throw new NotificationFailure(
      "Discord returned no message receipt; delivery is uncertain.",
      "unknown"
    );
  return id;
}

async function sendDiscord(
  n: Notification,
  webhookUrl: string,
  acknowledged = false
): Promise<string | null> {
  const embed: Record<string, unknown> = {
    title: truncate(n.title, DISCORD_TITLE_MAX),
    color: n.success ? EMBED_COLOR_OK : EMBED_COLOR_ERR,
    timestamp: new Date(Date.now()).toISOString(),
    footer: { text: "H-Tosho" },
  };
  if (n.description)
    embed.description = truncate(n.description, DISCORD_DESCRIPTION_MAX);
  const fields = (n.fields ?? [])
    .filter((f) => f.value.trim() !== "")
    .slice(0, DISCORD_FIELDS_MAX)
    .map((f) => {
      const out: Record<string, unknown> = {
        name: truncate(f.name, DISCORD_FIELD_NAME_MAX),
        value: truncate(f.value, DISCORD_FIELD_VALUE_MAX),
      };
      if (f.inline) out.inline = true;
      return out;
    });
  if (fields.length) embed.fields = fields;
  if (n.coverUrl) embed.thumbnail = { url: n.coverUrl };
  return postDiscord(webhookUrl, embed, acknowledged);
}

export async function testNotification(
  settings = getNotificationSettings()
): Promise<{ discord: string }> {
  const out = { discord: "disabled" };
  if (settings.discord.enabled && settings.discord.webhookUrl) {
    const send = () =>
      sendDiscord(
        {
          title: "H-Tosho",
          description: "Discord webhook works.",
          success: true,
        },
        settings.discord.webhookUrl
      );
    try {
      try {
        await send();
      } catch (error) {
        if (
          !(error instanceof NotificationFailure) ||
          error.retryAfterMs === undefined
        )
          throw error;
        // Someone is waiting for this answer, so one short retry is enough.
        await sleep(Math.min(error.retryAfterMs, 30_000));
        await send();
      }
      out.discord = "ok";
    } catch (e) {
      out.discord = e instanceof Error ? e.message : "failed";
    }
  }
  return out;
}
