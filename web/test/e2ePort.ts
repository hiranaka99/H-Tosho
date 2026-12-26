import { createHash } from "node:crypto";
import { availableParallelism } from "node:os";

/**
 * Browser tests run in this many Playwright workers, each with a server and
 * database of its own, because specs change what their server stores. Three
 * suit CI's four CPUs: with four, each test took up to twice as long.
 */
export const E2E_WORKERS = Math.min(3, availableParallelism());

/**
 * This checkout's own ports, worked out from its path, so browser tests can run
 * from several worktrees at once. They stay below the ports Windows reserves.
 */
function checkoutPort(): number {
  const hash = createHash("sha256")
    .update(import.meta.url)
    .digest();
  return 20_000 + (hash.readUInt32BE() % 8_000) * 3;
}

// The first E2E server's port; each further worker's server takes the next one.
// Set E2E_PORT to choose it yourself, for a second run from the same checkout.
const raw = process.env.E2E_PORT ?? String(checkoutPort());
const firstPort = Number(raw);
if (
  !Number.isInteger(firstPort) ||
  firstPort < 1 ||
  firstPort + E2E_WORKERS - 1 > 65_535
)
  throw new Error(
    `E2E_PORT must be a TCP port number with ${E2E_WORKERS - 1} more after it, got "${raw}".`
  );

// Playwright sets this in each worker process before it loads the config or a
// spec. It is unset in Playwright's main process and in the servers.
const worker = Number(process.env.TEST_PARALLEL_INDEX ?? 0);
if (worker >= E2E_WORKERS)
  throw new Error(
    `Only ${E2E_WORKERS} browser-test servers run, so use at most ${E2E_WORKERS} workers.`
  );

export const e2eOrigin = (port: number) => `http://127.0.0.1:${port}`;

/** Every worker's server port. */
export const E2E_PORTS = Array.from(
  { length: E2E_WORKERS },
  (_, index) => firstPort + index
);

/** This worker's server; in a server process, its own port. */
export const E2E_PORT = firstPort + worker;
export const E2E_ORIGIN = e2eOrigin(E2E_PORT);
