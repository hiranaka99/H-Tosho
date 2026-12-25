import {
  parseJobCommand,
  type JobPayload,
  type JobContext,
  type JobExecutionState,
} from "../contracts/jobs.js";
import {
  isPositiveId,
  isRecord,
  parseJsonRecord,
} from "../contracts/guards.js";
import { errMsg } from "../lib/errors.js";

export function readStateObject(json: string): Record<string, unknown> {
  return parseJsonRecord(json) ?? {};
}

export interface JobStateHydration {
  state?: Partial<JobExecutionState>;
  validationError?: string;
}

export type JobStateHydrator = (
  persistedState: Record<string, unknown>,
  rawPayload: Record<string, unknown>
) => JobStateHydration | void;

/**
 * Historical rows stay inspectable, but a malformed command is never made
 * executable by fallback. `state` is the persisted state object, decoded once
 * here so callers never parse the state column again.
 */
export function readJobPayload(
  type: unknown,
  json: string,
  stateJson = "{}",
  hydrateState?: JobStateHydrator
): {
  payload: JobPayload;
  validationError?: string;
  state: Record<string, unknown>;
  invalidState: boolean;
} {
  let raw: Record<string, unknown> = {};
  let objectPayload = false;
  try {
    const parsed: unknown = JSON.parse(json);
    if (isRecord(parsed)) {
      raw = parsed;
      objectPayload = true;
    }
  } catch {
    /* Recorded as a validation failure below. */
  }
  const parsedState = parseJsonRecord(stateJson);
  const persistedState = parsedState ?? {};
  const state = { ...raw, ...persistedState };
  let payload: JobPayload;
  let validationError: string | undefined;
  try {
    if (!objectPayload) throw new Error("Job payload must be an object");
    payload = parseJobCommand(type, raw).payload;
  } catch (error) {
    validationError = errMsg(error);
    payload = {
      seriesId: isPositiveId(raw.seriesId) ? raw.seriesId : undefined,
      libraryId: isPositiveId(raw.libraryId) ? raw.libraryId : undefined,
      seriesIds: Array.isArray(raw.seriesIds)
        ? raw.seriesIds.filter(isPositiveId)
        : undefined,
      path: typeof raw.path === "string" ? raw.path : undefined,
    };
  }
  if (isRecord(state.context) && Array.isArray(state.context.series)) {
    const context: JobContext = {
      series: state.context.series.filter(
        (target): target is { id: number; name: string } =>
          isRecord(target) &&
          isPositiveId(target.id) &&
          typeof target.name === "string"
      ),
      libraryId: isPositiveId(state.context.libraryId)
        ? state.context.libraryId
        : undefined,
      libraryName:
        typeof state.context.libraryName === "string"
          ? state.context.libraryName
          : undefined,
    };
    if (isPositiveId(state.context.seriesCount))
      context.seriesCount = state.context.seriesCount;
    payload.context = context;
  }
  if (Array.isArray(state.contextPendingSeriesIds))
    payload.contextPendingSeriesIds =
      state.contextPendingSeriesIds.filter(isPositiveId);
  const hydrated = hydrateState?.(persistedState, raw);
  if (hydrated?.state) Object.assign(payload, hydrated.state);
  if (hydrated?.validationError) validationError = hydrated.validationError;
  return {
    payload,
    validationError,
    state: persistedState,
    invalidState: !parsedState,
  };
}
