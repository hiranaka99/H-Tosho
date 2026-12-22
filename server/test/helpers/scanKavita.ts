import type { Job, JobPayload } from "../../src/jobs/queue.js";

/** Libraries of a fake Kavita: library id to the series it holds. */
export type FakeLibraries = Record<number, number[]>;

const READ_ONLY_POSTS = /\/(Series\/all-v2|Library\/scan(-all)?)(\?|$)/;

/**
 * A Kavita that answers what a background scan and an apply ask for. Series
 * are named `Series <id>` unless `names` says otherwise. `written` collects the
 * series each write names. With a `folder`, that is every library's root and
 * each series has its own folder in it.
 */
export function fakeKavita(
  libraries: FakeLibraries,
  {
    names = {},
    folder,
  }: { names?: Record<number, string>; folder?: string } = {}
) {
  const written = new Set<number>();
  const state = { libraries, scanStatusFails: false, offline: false };
  const libraryOf = (id: number) =>
    Number(
      Object.entries(state.libraries).find(([, ids]) => ids.includes(id))?.[0]
    );
  const series = (id: number) => ({
    id,
    libraryId: libraryOf(id),
    name: names[id] ?? `Series ${id}`,
    ...(folder ? { folderPath: `${folder}/${id}` } : {}),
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
      const id = /"(?:seriesId|id)":(\d+)/.exec(text)?.[1];
      written.add(Number(id));
    }
    if (url.endsWith("/Library/libraries"))
      return Response.json(
        Object.keys(state.libraries).map((id) => ({
          id: Number(id),
          name: `Library ${id}`,
          type: 0,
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
    if (metadata) return Response.json({ seriesId: Number(metadata[1]) });
    const one = /\/Series\/(\d+)$/.exec(url);
    if (one) return Response.json(series(Number(one[1])));
    if (/\/(Library|Series)\//.test(url)) return Response.json({});
    throw new Error(`Unexpected fetch: ${url}`);
  };
  return { state, written, fetch };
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
