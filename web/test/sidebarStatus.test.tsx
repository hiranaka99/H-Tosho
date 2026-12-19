// oxlint-disable-next-line import/no-unassigned-import -- registers the DOM before React loads
import "./dom.ts";
import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";
import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { SidebarStatus } from "../src/components/SidebarStatus.tsx";
import type { Job } from "../src/lib/api/jobs.ts";

afterEach(() => mock.restoreAll());

const task = (id: number, overrides: Partial<Job> = {}): Job => ({
  id,
  type: "scan-new",
  payload: {},
  status: "completed",
  progressCurrent: 1,
  progressTotal: 1,
  result: null,
  errorMessage: null,
  createdAt: "2026-11-29T00:00:00.000Z",
  startedAt: "2026-11-29T00:00:00.000Z",
  finishedAt: "2026-11-29T00:00:01.000Z",
  dismissedAt: null,
  ...overrides,
});

function renderSidebar(jobs: Job[]) {
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
      mutations: { gcTime: Infinity },
    },
  });
  qc.setQueryData<Job[]>(["jobs"], jobs);
  let commits = 0;
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <React.Profiler id="sidebar" onRender={() => commits++}>
          <SidebarStatus />
        </React.Profiler>
      </MemoryRouter>
    </QueryClientProvider>
  );
  return { qc, commits: () => commits };
}

/** Replace the Task list and let the cache's batched notifications reach React. */
async function setJobs(qc: QueryClient, jobs: Job[]) {
  await act(async () => {
    qc.setQueryData<Job[]>(["jobs"], jobs);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

/** Let a started mutation reach its request. */
const settle = () => act(async () => {});

void test("sidebar Cancel sends one request for a Task however often it is clicked", async () => {
  let release!: () => void;
  const cancels: string[] = [];
  const { qc } = renderSidebar([
    task(1, { status: "running", startedAt: null, finishedAt: null }),
  ]);
  // Happy DOM would keep the refetch timeout alive after the mocked reply.
  mock.method(AbortSignal, "timeout", () => new AbortController().signal);
  mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
    if (url === "/api/jobs") {
      return Promise.resolve(Response.json(qc.getQueryData(["jobs"])));
    }
    assert.equal(init.method, "POST");
    cancels.push(url);
    return new Promise<Response>((resolve) => {
      release = () => resolve(Response.json({ ok: true }));
    });
  });
  const cancel = screen.getByRole("button", { name: /^Cancel / });

  fireEvent.click(cancel);
  fireEvent.click(cancel);
  fireEvent.click(cancel);
  await settle();
  assert.deepEqual(cancels, ["/api/jobs/1/cancel"]);

  await act(async () => release());
  fireEvent.click(cancel);
  await settle();
  assert.deepEqual(cancels, ["/api/jobs/1/cancel", "/api/jobs/1/cancel"]);
});

void test("edits to Settled Tasks that keep the active summaries and attention count leave the sidebar steady", async () => {
  const running = task(1, {
    status: "running",
    startedAt: null,
    finishedAt: null,
  });
  const failed = task(2, { status: "failed", errorMessage: "Boom" });
  const done = task(3);
  const { qc, commits } = renderSidebar([running, failed, done]);
  assert.ok(screen.getByText("Needs attention · 1"));
  const before = commits();

  await setJobs(qc, [
    running,
    { ...failed, errorMessage: "Boom again" },
    { ...done, result: { processed: 4 } },
  ]);
  assert.equal(commits(), before);

  await setJobs(qc, [
    running,
    { ...failed, dismissedAt: "2026-11-29T01:00:00.000Z" },
    done,
  ]);
  assert.equal(commits(), before + 1);
  assert.equal(screen.queryByText(/^Needs attention/), null);
});
