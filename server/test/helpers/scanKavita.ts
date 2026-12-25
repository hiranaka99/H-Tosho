import type { JobPayload } from "../../src/contracts/jobs.js";
import type { Job } from "../../src/jobs/queue.js";

/** Libraries of a fake Kavita: library id to the series it holds. */
export type FakeLibraries = Record<number, number[]>;

/** A series' own fields, its metadata and its volumes, as Kavita answers them. */
export interface FakeDetails {
  series?: object;
  metadata?: object;
  volumes?: object[];
  /** The files Kavita records for the series, as Kavita spells their paths. */
  files?: string[];
}

const READ_ONLY_POSTS = /\/(Series\/all-v2|Library\/scan(-all)?)(\?|$)/;

/**
 * A Kavita that answers what a background scan and an apply ask for. Series
 * are named `Series <id>` unless `names` says otherwise. `written` collects the
 * series each write names, and `writes` the whole requests. With an `installId`
 * it reports itself as that installation to an admin's Auth Key, or to any
 * user's when `admin` is false. With a `folder`, that is every library's root
 * and each series has its own folder in it. It keeps what is written to a
 * series: `state.details` holds that, and starts with the given `details`.
 * With `refuseWrites` it answers every write with an error.
 */
export function fakeKavita(
  libraries: FakeLibraries,
  installId?: string,
  {
    names = {},
    folder,
    details = {},
    libraryTypes = {},
  }: {
    names?: Record<number, string>;
    folder?: string;
    details?: Record<number, FakeDetails>;
    libraryTypes?: Record<number, number>;
  } = {}
) {
  const written = new Set<number>();
  const writes: { url: string; body: unknown }[] = [];
  const state = {
    libraries,
    scanStatusFails: false,
    offline: false,
    installId,
    admin: true,
    details: structuredClone(details),
    refuseWrites: false,
  };
  const libraryOf = (id: number) =>
    Number(
      Object.entries(state.libraries).find(([, ids]) => ids.includes(id))?.[0]
    );
  const series = (id: number) => ({
    id,
    libraryId: libraryOf(id),
    name: names[id] ?? `Series ${id}`,
    ...(folder ? { folderPath: `${folder}/${id}` } : {}),
    ...state.details[id]?.series,
  });
  const fetch = async (
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    const url = String(input);
    if (state.offline) return Response.json({}, { status: 403 });
    const body: unknown = init?.body ? JSON.parse(String(init.body)) : {};
    if ((init?.method ?? "GET") !== "GET" && !READ_ONLY_POSTS.test(url)) {
      const text = JSON.stringify(body);
      const id =
        /"seriesId":(\d+)/.exec(text)?.[1] ?? /"id":(\d+)/.exec(text)?.[1];
      written.add(Number(id));
      writes.push({ url, body });
      if (state.refuseWrites) return Response.json({}, { status: 400 });
      const saved = (state.details[Number(id)] ??= {});
      if (url.endsWith("/Series/update"))
        saved.series = { ...saved.series, ...(body as object) };
      if (url.endsWith("/Series/metadata"))
        saved.metadata = (body as { seriesMetadata: object }).seriesMetadata;
    }
    if (url.endsWith("/Server/server-info-slim"))
      return Response.json({
        kavitaVersion: "0.9.1.0",
        installId: state.installId,
      });
    if (url.endsWith("/Account"))
      return Response.json({ roles: state.admin ? ["Admin"] : [] });
    if (url.endsWith("/Library/libraries"))
      return Response.json(
        Object.keys(state.libraries).map((id) => ({
          id: Number(id),
          name: `Library ${id}`,
          type: libraryTypes[Number(id)] ?? 0,
          ...(folder ? { folders: [folder] } : {}),
        }))
      );
    if (url.includes("/Series/all-v2")) {
      const { statements } = body as { statements: { value: string }[] };
      return Response.json(
        (state.libraries[Number(statements[0].value)] ?? []).map(series)
      );
    }
    if (url.includes("/Server/is-task-running"))
      return Response.json(false, {
        status: state.scanStatusFails ? 403 : 200,
      });
    const metadata = /\/Series\/metadata\?seriesId=(\d+)/.exec(url);
    if (metadata)
      return Response.json({
        ...state.details[Number(metadata[1])]?.metadata,
        seriesId: Number(metadata[1]),
      });
    const volumes = /\/Series\/volumes\?seriesId=(\d+)/.exec(url);
    if (volumes)
      return Response.json(state.details[Number(volumes[1])]?.volumes ?? []);
    const chapters = /\/Search\/chapters-by-series\?seriesId=(\d+)/.exec(url);
    if (chapters)
      return Response.json(
        (state.details[Number(chapters[1])]?.files ?? []).map(
          (filePath, index) => ({ id: index + 1, files: [{ filePath }] })
        )
      );
    const one = /\/Series\/(\d+)$/.exec(url);
    if (one) return Response.json(series(Number(one[1])));
    if (/\/(Library|Series)\//.test(url)) return Response.json({});
    throw new Error(`Unexpected fetch: ${url}`);
  };
  return { state, written, writes, fetch };
}

export function scanJob(
  type: Job["type"] = "scan-new",
  payload: JobPayload = {}
): Job {
  return {
    id: 999,
    type,
    payload,
    status: "running",
    progressCurrent: 0,
    progressTotal: 0,
    result: null,
    errorMessage: null,
    createdAt: new Date().toISOString(),
    startedAt: null,
    finishedAt: null,
    dismissedAt: null,
  };
}
