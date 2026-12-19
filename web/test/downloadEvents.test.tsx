// oxlint-disable-next-line import/no-unassigned-import -- registers the DOM before React loads
import "./dom.ts";
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import {
  STREAM_REOPEN_MS,
  useDownloadEvents,
} from "../src/lib/useDownloadEvents.ts";

/** The download stream as the browser offers it, driven by the test. */
class FakeStream {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static opened: FakeStream[] = [];

  readyState: number = FakeStream.CONNECTING;
  onerror: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;

  constructor(readonly url: string) {
    FakeStream.opened.push(this);
  }

  close() {
    this.readyState = FakeStream.CLOSED;
  }

  /** The server answers with the full list, as on every connect. */
  snapshot() {
    this.readyState = FakeStream.OPEN;
    this.onmessage?.(
      new MessageEvent("message", {
        data: JSON.stringify({ type: "snapshot", tasks: [] }),
      })
    );
  }

  /** The connection dropped; the browser is connecting again by itself. */
  drop() {
    this.readyState = FakeStream.CONNECTING;
    this.onerror?.(new Event("error"));
  }

  /** An HTTP error answered the connection: the browser gives up for good. */
  fail() {
    this.readyState = FakeStream.CLOSED;
    this.onerror?.(new Event("error"));
  }
}

const globals = globalThis as { EventSource?: unknown };
const browserStream = globals.EventSource;

beforeEach(() => {
  window.history.replaceState(null, "", "/downloader?tab=downloads");
  FakeStream.opened = [];
  globals.EventSource = FakeStream;
  mock.timers.enable({ apis: ["setTimeout"] });
});

afterEach(() => {
  mock.timers.reset();
  globals.EventSource = browserStream;
});

function renderStream() {
  const qc = new QueryClient();
  return renderHook(
    () =>
      useDownloadEvents(
        () => {},
        () => {}
      ),
    {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      ),
    }
  );
}

void test("a download stream the browser gave up on is opened again", () => {
  const hook = renderStream();
  assert.equal(FakeStream.opened.length, 1);
  assert.equal(FakeStream.opened[0].url, "/api/downloads/events");
  act(() => FakeStream.opened[0].snapshot());
  assert.equal(hook.result.current, "live");

  // A proxy answering 502 while the server restarts ends the stream for good.
  act(() => FakeStream.opened[0].fail());
  assert.equal(hook.result.current, "offline");
  act(() => mock.timers.tick(STREAM_REOPEN_MS - 1));
  assert.equal(FakeStream.opened.length, 1, "Opened again too early");
  act(() => mock.timers.tick(1));
  assert.equal(FakeStream.opened.length, 2, "Never opened again");

  // Still no server: it keeps trying, one stream at a time.
  act(() => FakeStream.opened[1].fail());
  act(() => mock.timers.tick(STREAM_REOPEN_MS));
  assert.equal(FakeStream.opened.length, 3);

  act(() => FakeStream.opened[2].snapshot());
  assert.equal(hook.result.current, "live");
  act(() => mock.timers.tick(STREAM_REOPEN_MS * 3));
  assert.equal(FakeStream.opened.length, 3, "Opened beside a live stream");
});

void test("a dropped download stream the browser is reconnecting is left to it", () => {
  const hook = renderStream();
  act(() => FakeStream.opened[0].snapshot());
  act(() => FakeStream.opened[0].drop());
  assert.equal(hook.result.current, "offline");
  act(() => mock.timers.tick(STREAM_REOPEN_MS * 3));
  assert.equal(FakeStream.opened.length, 1);
  act(() => FakeStream.opened[0].snapshot());
  assert.equal(hook.result.current, "live");
});

void test("leaving the app stops a download stream that was waiting to open again", () => {
  const hook = renderStream();
  act(() => FakeStream.opened[0].fail());
  hook.unmount();
  mock.timers.tick(STREAM_REOPEN_MS * 3);
  assert.equal(FakeStream.opened.length, 1);
});
