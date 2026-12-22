import {
  downloadSourceError,
  type DownloadErrorCode,
} from "../../../server/src/contracts/downloads";

/** Name the site when it is known; generic copy keeps working without one. */
function named(
  help: { message: string; settings?: boolean },
  source?: string
): { message: string; settings?: boolean } {
  if (!source) return help;
  return {
    ...help,
    message: help.message
      .replace(/^The source/, source)
      .replace(/the source/g, source),
  };
}

/** Recovery copy for download and provider failures; retain the original in details. */
export function downloadErrorHelp(
  message: string,
  code?: DownloadErrorCode | null,
  source?: string
): { message: string; settings?: boolean } {
  return named(help[code ?? legacyDownloadError(message)], source);
}

const help: Record<DownloadErrorCode, { message: string; settings?: boolean }> =
  {
    cancelled: { message: "Download cancelled. Retry when you’re ready." },
    network: {
      message: "Could not reach the source. Check your connection, then retry.",
    },
    "rate-limit": {
      message:
        "The source is receiving too many requests. Wait a little, then retry.",
    },
    quota: {
      message:
        "Your image quota on the source is exhausted. Wait for it to reset, then retry.",
    },
    upstream: {
      message:
        "The source is temporarily unavailable. Try again in a few minutes.",
    },
    "access-denied": {
      message:
        "The source denied access. Check its connection settings before retrying.",
      settings: true,
    },
    "output-missing": {
      message: "Check the output folder in Download settings, then retry.",
      settings: true,
    },
    "disk-full": {
      message:
        "The output drive is out of disk space. Free up space or choose another folder, then retry.",
      settings: true,
    },
    permissions: {
      message:
        "H-Tosho cannot write to the output folder. Check its permissions or choose another folder, then retry.",
      settings: true,
    },
    "download-failed": {
      message:
        "The request could not finish. Retry, or open technical details to investigate.",
    },
  };

function legacyDownloadError(message: string): DownloadErrorCode {
  if (/cancelled by user/i.test(message)) return "cancelled";
  if (/ENOSPC|EDQUOT|no space left|disk full/i.test(message))
    return "disk-full";
  if (
    /download directory|output folder|downloadDirectory|ENOENT|no such file|directory.*not.*exist/i.test(
      message
    )
  )
    return "output-missing";
  if (/EACCES|EPERM|permission denied|not writable/i.test(message))
    return "permissions";
  return (
    downloadSourceError(message) ??
    (/timeout|timed out|fetch failed|network|ECONN|ENOTFOUND/i.test(message)
      ? "network"
      : "download-failed")
  );
}

/**
 * Why an automatic retry is waiting, phrased for a task H-Tosho is handling on
 * its own: no instruction to retry, because nothing is asked of the user.
 */
export function retryWaitReason(
  message: string | null,
  code: DownloadErrorCode | null,
  source: string
): string {
  const kind = code ?? downloadSourceError(message ?? "");
  if (kind === "rate-limit") return `${source} is limiting requests.`;
  if (kind === "upstream") return `${source} is temporarily unavailable.`;
  return `${source} could not be reached.`;
}
