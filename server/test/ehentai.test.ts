import assert from "node:assert/strict";
import { test } from "node:test";
import { ehentaiSiteForHost } from "../src/contracts/doujin.js";
import {
  classifyAccessEvidence,
  isPublicAddress,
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

test("only public internet addresses may be connected to", () => {
  for (const address of [
    "0.0.0.0",
    "10.0.0.1",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.31.255.255",
    "192.168.1.1",
    "224.0.0.1",
    "::",
    "::1",
    "0:0:0:0:0:0:0:1",
    "::ffff:10.0.0.1",
    "::ffff:a00:1",
    "fc00::1",
    "fe80::1",
    "fe90::1",
    "ff02::1",
    "not-an-address",
    "",
  ])
    assert.equal(isPublicAddress(address), false, address);
  for (const address of [
    "1.1.1.1",
    "100.128.0.1",
    "172.32.0.1",
    "::ffff:1.1.1.1",
    "2606:4700::1111",
  ])
    assert.equal(isPublicAddress(address), true, address);
});

// ---------------- access classification ----------------

test("only a member page verifies an account, and refusals and content gates stay distinct", () => {
  const member =
    '<form name="favform"></form>function update_fav_action(selbox) {}';
  const list = '<table class="itg gltc">list</table>';
  const noAccess = "ExHentai is only available to registered E-Hentai users.";
  for (const [site, path, body, state] of [
    ["exhentai", "favorites.php", member, "verified"],
    ["e-hentai", "favorites.php", member, "verified"],
    // The front page is identical for guests and members: it proves nothing.
    ["e-hentai", "", list, "unavailable"],
    ["exhentai", "favorites.php", "<html>hello</html>", "unavailable"],
    ["e-hentai", "favorites.php", "<html>hello</html>", "unavailable"],
    ["exhentai", "favorites.php", noAccess, "denied"],
    // Guests hitting a member page are redirected to the login form.
    ["e-hentai", "login.php", "login form", "denied"],
    ["exhentai", "login.php", list, "denied"],
    // ExHentai answers sessions without access with an empty 200 (seen live).
    ["exhentai", "favorites.php", "", "denied"],
    ["e-hentai", "", "Content Warning: adults only.", "content-warning"],
  ] as const)
    assert.equal(
      classifyAccessEvidence(site, {
        finalUrl: `https://${site}.org/${path}`,
        body,
      }).state,
      state,
      `${site} /${path} ${body}`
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
  const unpaced = { minGapMs: 0, maxConcurrent: 1 };
  resetEhentaiGate({ html: unpaced, api: unpaced });
  const gate = getEhentaiGate();
  const releaseHtml = await gate.html.acquire();
  let secondStarted = false;
  const second = gate.html.acquire().then((release) => {
    secondStarted = true;
    release();
    return undefined;
  });
  (await gate.api.acquire())();
  await sleep(20);
  assert.equal(secondStarted, false, "one html request at a time");
  releaseHtml();
  await second;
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

test("every lane keeps E-Hentai's 3-second gap by default", () => {
  resetEhentaiGate();
  for (const lane of Object.values(getEhentaiGate()))
    assert.equal((lane as { minGapMs: number }).minGapMs, 3000);
});

resetEhentaiGate();
