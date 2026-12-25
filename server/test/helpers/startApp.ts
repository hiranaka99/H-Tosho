import { fork } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { webAppHeaders } from "./webApp.js";

/** Start H-Tosho on a data folder, as a restart or an update does. */
export async function startApp(dataDir: string, webDist?: string) {
  const child = fork(
    path.join(import.meta.dirname, "appServer.ts"),
    webDist ? [webDist] : [],
    {
      execArgv: [
        "--import",
        import.meta.resolve("../../../scripts/ts-resolve-hook.mjs"),
      ],
      env: { ...process.env, HTOSHO_DATA_DIR: dataDir },
    }
  );
  const port: unknown = await Promise.race([
    once(child, "message").then(([message]: unknown[]) => message),
    once(child, "exit").then(([code]: unknown[]) => {
      throw new Error(`The app exited with code ${String(code)}`);
    }),
  ]);
  const origin = `http://127.0.0.1:${String(port)}`;
  return {
    origin,
    request: (
      url: string,
      options: { method?: string; body?: unknown; session?: string } = {}
    ) =>
      fetch(origin + url, {
        method: options.method ?? "GET",
        headers: {
          "content-type": "application/json",
          ...webAppHeaders,
          ...(options.session ? { cookie: options.session } : {}),
        },
        ...(options.body === undefined
          ? {}
          : { body: JSON.stringify(options.body) }),
      }),
    stop: async () => {
      if (child.exitCode !== null) return;
      const exited = once(child, "exit");
      child.disconnect();
      await exited;
    },
  };
}

export type App = Awaited<ReturnType<typeof startApp>>;
