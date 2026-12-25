import assert from "node:assert/strict";
import { test } from "node:test";
import { ehentaiSiteForHost } from "../src/contracts/doujin.js";
import {
  classifyAccessEvidence,
  testEhentaiAccess,
} from "../src/downloader/ehentaiClient.js";
import {
  getEhentaiGate,
  resetEhentaiGate,
  RequestAbortedError,
} from "../src/downloader/ehentaiGate.js";
import { stubEhentaiTransport } from "./helpers/ehentaiTransport.js";

// Gallery identity and link parsing are covered by the descriptor contract
// suite (doujinProviderDescriptors.test.ts).

test("family site lookup accepts only the exact hosts", () => {
  assert.equal(ehentaiSiteForHost("EXHENTAI.ORG"), "exhentai");
  assert.equal(ehentaiSiteForHost("e-hentai.org"), "e-hentai");
  assert.equal(ehentaiSiteForHost("www.e-hentai.org"), null);
  assert.equal(ehentaiSiteForHost("exhentai.org.evil.test"), null);
});

// ---------------- access classification ----------------

const page = (finalUrl: string, body = "") => ({ finalUrl, body });

test("classifyAccessEvidence requires a member page for verified", () => {
  const memberBody =
    '<form name="favform"></form>function update_fav_action(selbox) {}';
  assert.equal(
    classifyAccessEvidence(
      "exhentai",
      page("https://exhentai.org/favorites.php", memberBody)
    ).state,
    "verified"
  );
  assert.equal(
    classifyAccessEvidence(
      "e-hentai",
      page("https://e-hentai.org/favorites.php", memberBody)
    ).state,
    "verified"
  );
  // The public front page is identical for guests and members, so a plain
  // gallery list must never verify a session.
  assert.equal(
    classifyAccessEvidence(
      "e-hentai",
      page(
        "https://e-hentai.org/",
        '<table class="itg gltc">gallery list</table>'
      )
    ).state,
    "unavailable"
  );
  // HTTP 200 without a member page is never verified.
  assert.equal(
    classifyAccessEvidence(
      "exhentai",
      page("https://exhentai.org/favorites.php", "<html>hello</html>")
    ).state,
    "unavailable"
  );
});

test("classifyAccessEvidence detects denials, including login redirects and empty ExHentai responses", () => {
  assert.equal(
    classifyAccessEvidence(
      "exhentai",
      page(
        "https://exhentai.org/favorites.php",
        "ExHentai is only available to registered E-Hentai users."
      )
    ).state,
    "denied"
  );
  // Guests hitting a member page are redirected to the login form.
  assert.equal(
    classifyAccessEvidence(
      "e-hentai",
      page("https://e-hentai.org/login.php", "login form")
    ).state,
    "denied"
  );
  assert.equal(
    classifyAccessEvidence(
      "exhentai",
      page("https://exhentai.org/login.php", '<table class="itg gltc">')
    ).state,
    "denied"
  );
  // ExHentai answers 200 with an empty body for sessions without ExHentai
  // access (observed live).
  assert.equal(
    classifyAccessEvidence(
      "exhentai",
      page("https://exhentai.org/favorites.php", "")
    ).state,
    "denied"
  );
  // A 200 on the member page that is neither a member page nor a known
  // denial is an unknown response, not a denial.
  assert.equal(
    classifyAccessEvidence(
      "e-hentai",
      page("https://e-hentai.org/favorites.php", "<html>hello</html>")
    ).state,
    "unavailable"
  );
});

test("classifyAccessEvidence recognizes a content gate", () => {
  assert.equal(
    classifyAccessEvidence(
      "e-hentai",
      page("https://e-hentai.org/", "Content Warning: adult content only.")
    ).state,
    "content-warning"
  );
});

test("an access test keeps refusals, rate limits, quota and outages distinct", async (t) => {
  resetEhentaiGate({ html: { minGapMs: 0, maxConcurrent: 1 } });
  let status = 0;
  stubEhentaiTransport(t, () => ({ body: "", status }));
  t.after(() => resetEhentaiGate());
  const session = { ipb_member_id: "1", ipb_pass_hash: "a".repeat(32) };
  for (const [code, state] of [
    [403, "denied"],
    [429, "rate-limited"],
    [503, "unavailable"],
    [509, "quota-limited"],
  ] as const) {
    status = code;
    const { eHentai, exHentai } = await testEhentaiAccess(session);
    assert.deepEqual([eHentai.state, exHentai.state], [state, state]);
  }
});

// ---------------- request gate ----------------
//
// The gate IS a wall-clock pacing mechanism; these tests deliberately
// exercise real intervals (the production contract is a real-time minimum
// gap), so fake timers would mock the behavior under test. Gaps are kept
// small to keep the suite fast.

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

test("gate paces sequential starts by at least the minimum gap", async () => {
  resetEhentaiGate({ html: { minGapMs: 80, maxConcurrent: 4 } });
  const gate = getEhentaiGate();
  const startedAt = Date.now();
  const release1 = await gate.html.acquire();
  release1();
  await gate.html.acquire().then((release) => release());
  assert.ok(
    Date.now() - startedAt >= 80,
    "the second start must wait for the pacing gap"
  );
});

test("gate bounds per-lane concurrency; lanes are independent", async () => {
  resetEhentaiGate({
    html: { minGapMs: 20, maxConcurrent: 1 },
    api: { minGapMs: 0, maxConcurrent: 1 },
  });
  const gate = getEhentaiGate();
  const order: string[] = [];
  const htmlHold = gate.html.acquire().then(async (release) => {
    order.push("html-start");
    await sleep(60); // hold the html slot
    order.push("html-end");
    release();
    return undefined;
  });
  const htmlSecond = gate.html.acquire().then(async (release) => {
    // One html request in flight: the second must start after the first ends
    // (the api lane interleaving is fine — lanes are independent).
    const htmlOrder = order.filter((entry) => entry.startsWith("html"));
    assert.deepEqual(
      htmlOrder,
      ["html-start", "html-end"],
      "second html request started while the first was active"
    );
    order.push("html-second");
    release();
    return undefined;
  });
  // The api lane is a separate lane: it proceeds while html is busy.
  const apiRequest = gate.api.acquire().then(async (release) => {
    order.push("api");
    release();
    return undefined;
  });
  const result = await Promise.all([htmlHold, htmlSecond, apiRequest]);
  assert.ok(Array.isArray(result));
  assert.equal(
    order[order.length - 1],
    "html-second",
    "the second html request finishes last"
  );
  assert.deepEqual(order.toSorted(), [
    "api",
    "html-end",
    "html-second",
    "html-start",
  ]);
});

test("gate cooldown defers starts and reports remaining time", async () => {
  resetEhentaiGate({ html: { minGapMs: 20, maxConcurrent: 1 } });
  const gate = getEhentaiGate();
  gate.html.setCooldown(Date.now() + 100);
  assert.ok(gate.html.estimatedWaitMs() >= 70, "cooldown must be reported");
  const startedAt = Date.now();
  const release = await gate.html.acquire();
  release();
  assert.ok(
    Date.now() - startedAt >= 70,
    "the start must wait out the cooldown"
  );
  // A longer cooldown is a strict increase; shorter ones never move it back.
  gate.html.setCooldown(Date.now() + 60_000);
  assert.ok(gate.html.estimatedWaitMs() > 59_000);
  gate.html.setCooldown(Date.now() + 10);
  assert.ok(
    gate.html.estimatedWaitMs() > 59_000,
    "an earlier cooldown must not shorten a longer one"
  );
});

test("gate honors caller cancellation, including queued waiters", async () => {
  resetEhentaiGate({ html: { minGapMs: 20, maxConcurrent: 1 } });
  const gate = getEhentaiGate();

  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    gate.html.acquire(preAborted.signal),
    (error: unknown) => error instanceof RequestAbortedError
  );

  const first = gate.html.acquire().then(async (release) => {
    await sleep(60);
    release();
    return undefined;
  });
  const queued = new AbortController();
  const second = gate.html.acquire(queued.signal);
  await sleep(20); // let the waiter enter the queue
  queued.abort();
  await assert.rejects(
    second,
    (error: unknown) => error instanceof RequestAbortedError
  );
  await first;
});

test("previews may start a small burst close together, then keep to the paced rate", async () => {
  resetEhentaiGate({
    html: { minGapMs: 2000, maxConcurrent: 1, previewBurst: 3 },
  });
  const { html } = getEhentaiGate();
  const startedAt = Date.now();
  const starts: number[] = [];
  const stop = new AbortController();
  const waiting = Array.from({ length: 4 }, async () => {
    const release = await html.acquire(stop.signal, { preview: true });
    starts.push(Date.now() - startedAt);
    release();
  });
  await Promise.all(waiting.slice(0, 3));
  assert.ok(starts[1] - starts[0] >= 240, "burst requests are still spaced");
  assert.ok(starts[2] < 1500, `the burst took ${starts[2]} ms`);
  await sleep(400);
  assert.equal(starts.length, 3, "the burst is spent");
  stop.abort();
  await assert.rejects(waiting[3], RequestAbortedError);
});

test("a preview burst overtakes a waiting request only as often as the burst allows", async () => {
  resetEhentaiGate({
    html: { minGapMs: 400, maxConcurrent: 1, previewBurst: 2 },
  });
  const { html } = getEhentaiGate();
  const order: string[] = [];
  const run = async (name: string, preview: boolean) => {
    const release = await html.acquire(undefined, { preview });
    order.push(name);
    release();
  };
  await Promise.all([
    run("first", false),
    run("download", false),
    run("preview 1", true),
    run("preview 2", true),
    run("preview 3", true),
  ]);
  assert.deepEqual(order, [
    "first",
    "preview 1",
    "preview 2",
    "download",
    "preview 3",
  ]);
});

test("no preview burst follows a cooldown", async () => {
  resetEhentaiGate({
    html: { minGapMs: 1000, maxConcurrent: 1, previewBurst: 4 },
  });
  const { html } = getEhentaiGate();
  html.setCooldown(Date.now() + 50);
  (await html.acquire(undefined, { preview: true }))();
  const stop = new AbortController();
  let started = false;
  const second = html
    .acquire(stop.signal, { preview: true })
    .then(() => (started = true));
  await sleep(500);
  assert.equal(started, false);
  stop.abort();
  await assert.rejects(second, RequestAbortedError);
});

test("gate reset drops pacing state and restores production defaults", async () => {
  resetEhentaiGate({ html: { minGapMs: 80, maxConcurrent: 1 } });
  const gate = getEhentaiGate();
  const release = await gate.html.acquire();
  release();
  gate.html.setCooldown(Date.now() + 1000);
  resetEhentaiGate(); // production defaults again: 3000ms gap, fresh lanes
  const fresh = getEhentaiGate();
  assert.notEqual(fresh, gate);
  assert.equal(
    fresh.html.estimatedWaitMs(),
    0,
    "cooldown state must not survive a reset"
  );

  // The first start on a fresh lane is immediate; the SECOND start must sit
  // out the full production 3000ms gap. Verify it is still parked at 250ms
  // without waiting for the gap itself.
  const firstRelease = await fresh.html.acquire();
  firstRelease();
  const controller = new AbortController();
  const parked = fresh.html.acquire(controller.signal);
  const settledBy = await Promise.race([
    parked.then(() => "settled"),
    sleep(250).then(() => "still-parked"),
  ]);
  assert.equal(
    settledBy,
    "still-parked",
    "the second start must wait for the production 3s gap"
  );
  controller.abort();
  await assert.rejects(
    parked,
    (error: unknown) => error instanceof RequestAbortedError
  );
});

resetEhentaiGate();
