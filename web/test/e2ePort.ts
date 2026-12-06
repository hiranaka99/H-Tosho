// The E2E server's port. Set E2E_PORT to run browser tests from several
// worktrees at once; Playwright passes it on to the server it starts.
const raw = process.env.E2E_PORT ?? "18787";
const port = Number(raw);
if (!Number.isInteger(port) || port < 1 || port > 65_535)
  throw new Error(`E2E_PORT must be a TCP port number, got "${raw}".`);

export const E2E_PORT = port;
export const E2E_ORIGIN = `http://127.0.0.1:${port}`;
