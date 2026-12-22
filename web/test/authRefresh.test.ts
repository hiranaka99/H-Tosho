import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import {
  AUTH_SESSION_HINT_KEY,
  createSingleFlight,
  prefetchLandingRouteData,
  readAuthSessionHint,
  writeAuthSessionHint,
} from "../src/lib/authBootstrap.js";

const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalWindow === undefined) {
    Reflect.deleteProperty(globalThis, "window");
  } else {
    globalThis.window = originalWindow;
  }
});

test("createSingleFlight coalesces concurrent bursts and resets after completion or error", async () => {
  let runs = 0;
  let resolveRun!: (value: string) => void;
  let rejectRun!: (reason: Error) => void;
  let failNext = false;

  const load = createSingleFlight(
    () =>
      new Promise<string>((resolve, reject) => {
        runs++;
        if (failNext) rejectRun = reject;
        else resolveRun = resolve;
      })
  );

  const burst = [load(), load(), load(), load(), load()];
  assert.equal(runs, 1);
  assert.equal(burst[0], burst[1]);
  assert.equal(burst[1], burst[4]);

  resolveRun("ok-1");
  assert.deepEqual(await Promise.all(burst), [
    "ok-1",
    "ok-1",
    "ok-1",
    "ok-1",
    "ok-1",
  ]);

  // After failure, the flight clears so a retry starts a fresh run.
  failNext = true;
  const errBurst = [load(), load()];
  assert.equal(runs, 2);
  rejectRun(new Error("boom"));
  await assert.rejects(() => errBurst[0]!, /boom/);
  await assert.rejects(() => errBurst[1]!, /boom/);

  failNext = false;
  const next = load();
  assert.equal(runs, 3);
  resolveRun("ok-2");
  assert.equal(await next, "ok-2");
});

test("a new tab reuses the hint and even a silent landing 401 clears it", async () => {
  const map = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => map.set(key, value),
    removeItem: (key: string) => map.delete(key),
  };
  Reflect.set(globalThis, "window", { localStorage });
  writeAuthSessionHint(true);
  assert.equal(map.get(AUTH_SESSION_HINT_KEY), "1");
  Reflect.set(globalThis, "window", { localStorage });
  assert.equal(readAuthSessionHint(), true);

  globalThis.fetch = async () => Response.json({}, { status: 401 });
  const qc = new QueryClient();
  prefetchLandingRouteData(qc, "/jobs");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(readAuthSessionHint(), false);
});

test("auth session hint helpers round-trip safely and tolerate failing storage", () => {
  const map = new Map<string, string>();
  const storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  } as unknown as Storage;

  assert.equal(readAuthSessionHint(storage), false);
  writeAuthSessionHint(true, storage);
  assert.equal(map.get(AUTH_SESSION_HINT_KEY), "1");
  assert.equal(readAuthSessionHint(storage), true);

  writeAuthSessionHint(false, storage);
  assert.equal(map.has(AUTH_SESSION_HINT_KEY), false);
  assert.equal(readAuthSessionHint(storage), false);

  const throwingStorage = {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("blocked");
    },
    removeItem: () => {
      throw new Error("blocked");
    },
  } as unknown as Storage;
  assert.equal(readAuthSessionHint(throwingStorage), false);
  assert.doesNotThrow(() => writeAuthSessionHint(true, throwingStorage));
  assert.doesNotThrow(() => writeAuthSessionHint(false, throwingStorage));
  assert.equal(readAuthSessionHint(null), false);
});

test("prefetchLandingRouteData prefetches primary queries per route without dispatching htosho:unauthorized on 401", async () => {
  let unauthorizedCount = 0;
  (globalThis as unknown as { window: unknown }).window = {
    dispatchEvent: (event: Event) => {
      if (event.type === "htosho:unauthorized") unauthorizedCount++;
      return true;
    },
  };

  const routes: [string, string[]][] = [
    [
      "/",
      [
        "/api/home/matches",
        "/api/home/updates",
        "/api/watched-searches/feed?view=inbox&offset=0&limit=4&includeWatches=false",
      ],
    ],
    [
      "/libraries/4",
      [
        "/api/kavita/libraries",
        "/api/kavita/libraries/4/series",
        "/api/libraries/4/override",
        "/api/series/low-confidence",
        "/api/kavita/status",
      ],
    ],
    [
      "/libraries/review?filter=all",
      [
        "/api/kavita/libraries",
        "/api/series/needs-review",
        "/api/series/low-confidence",
        "/api/kavita/status",
      ],
    ],
    ["/jobs", ["/api/jobs"]],
    [
      "/downloader",
      [
        "/api/doujin/providers",
        "/api/downloads/completed",
        "/api/watched-searches?includeResults=false",
      ],
    ],
    [
      "/settings",
      [
        "/api/settings",
        "/api/settings/library-path-mappings",
        "/api/kavita/status",
        "/api/providers",
      ],
    ],
  ];

  for (const [pathname, expectedPaths] of routes) {
    const requested: string[] = [];
    globalThis.fetch = async (input) => {
      requested.push(String(input));
      return Response.json(
        { error: "Authentication required" },
        { status: 401 }
      );
    };
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: 1 } },
    });
    prefetchLandingRouteData(qc, pathname);
    assert.ok(
      !requested.some((path) => /doujin|watched-searches|downloads/.test(path))
    );
    prefetchLandingRouteData(qc, pathname, "gallery");
    // Allow queued microtasks & single fetch cycle (retry: false means 1 attempt each).
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(requested.toSorted(), expectedPaths.toSorted());
    assert.equal(unauthorizedCount, 0);
  }
});
