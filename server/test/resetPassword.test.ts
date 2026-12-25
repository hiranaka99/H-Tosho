/** The command runs in a process of its own beside a real server, as users run it. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import Database from "better-sqlite3";
import { startApp, type App } from "./helpers/startApp.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-reset-password-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const owner = { username: "owner", password: "correct horse" };
const newPassword = "battery staple";

/** Run the command, typing each answer once it asks for the next one. */
async function runCommand(
  dataDir: string,
  answers: string[],
  { terminal = true } = {}
) {
  const child = spawn(
    process.execPath,
    [
      "--import",
      import.meta.resolve("../../scripts/ts-resolve-hook.mjs"),
      ...(terminal
        ? ["--import", import.meta.resolve("./helpers/fakeTerminal.ts")]
        : []),
      path.join(import.meta.dirname, "..", "src", "resetPassword.ts"),
    ],
    // The limit only ends a command left waiting for an answer nobody gives.
    { env: { ...process.env, HTOSHO_DATA_DIR: dataDir }, timeout: 20_000 }
  );
  let output = "";
  let answered = 0;
  const read = (chunk: Buffer) => {
    output += chunk.toString();
    const asked = output.match(/password: /g)?.length ?? 0;
    while (answered < Math.min(asked, answers.length))
      child.stdin.write(answers[answered++]);
  };
  child.stdout.on("data", read);
  child.stderr.on("data", read);
  const [code]: unknown[] = await once(child, "close");
  return { code, output };
}

const signIn = (app: App, password: string) =>
  app.request("/api/auth/login", {
    method: "POST",
    body: { username: owner.username, password },
  });

async function setUp(app: App): Promise<string> {
  const response = await app.request("/api/auth/setup", {
    method: "POST",
    body: owner,
  });
  assert.equal(response.status, 201);
  return response.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
}

test("the command sets a new password, ends every session and keeps the account", async () => {
  const dataDir = path.join(root, "reset");
  let app = await startApp(dataDir);
  try {
    const session = await setUp(app);
    const { code, output } = await runCommand(dataDir, [
      `${newPassword}\r`,
      `${newPassword}\r`,
    ]);
    assert.equal(code, 0, output);
    assert.match(output, /owner/);
    assert.match(output, /Restart H-Tosho/);
    assert.equal(output.includes(newPassword), false, "it hides what is typed");
    assert.equal((await app.request("/api/health", { session })).status, 401);
  } finally {
    await app.stop();
  }

  app = await startApp(dataDir);
  try {
    const status = await app.request("/api/auth/status");
    assert.deepEqual(await status.json(), {
      setupRequired: false,
      authenticated: false,
      username: null,
      doujinFeatures: null,
    });
    assert.equal((await signIn(app, owner.password)).status, 401);
    assert.equal((await signIn(app, newPassword)).status, 200);
  } finally {
    await app.stop();
  }
});

test("without an account the command says so and creates nothing", async () => {
  const empty = path.join(root, "empty");
  const { code, output } = await runCommand(empty, []);
  assert.equal(code, 1);
  assert.match(output, /There is no H-Tosho account/);
  assert.equal(fs.existsSync(empty), false);

  const dataDir = path.join(root, "not-set-up");
  const app = await startApp(dataDir);
  try {
    const beforeSetup = await runCommand(dataDir, []);
    assert.equal(beforeSetup.code, 1);
    assert.match(beforeSetup.output, /There is no H-Tosho account/);
    await setUp(app); // first-time setup is still open
  } finally {
    await app.stop();
  }
});

test("an answer the app would refuse, a mismatch, a cancel or no terminal leaves the password alone", async () => {
  const dataDir = path.join(root, "refused");
  const app = await startApp(dataDir);
  try {
    const session = await setUp(app);
    const refused: [RegExp, string[], { terminal: boolean }?][] = [
      [/at least 8 characters/, ["short\r"]],
      [/do not match/, [`${newPassword}\r`, "battery stable\r"]],
      // The up arrow must not bring the first answer back.
      [/do not match/, [`${newPassword}\r`, "\u001b[A\r"]],
      [/Cancelled/, [`${newPassword}\r`, "\u0003"]],
      [/Cancelled/, ["\u0004"]],
      [/interactive terminal/, [], { terminal: false }],
    ];
    for (const [reason, answers, options] of refused) {
      const { code, output } = await runCommand(dataDir, answers, options);
      assert.equal(code, 1, output);
      assert.match(output, reason);
      assert.match(output, /was not changed/);
      assert.equal(output.includes(newPassword), false);
    }
    assert.equal((await app.request("/api/health", { session })).status, 200);
    assert.equal((await signIn(app, owner.password)).status, 200);
  } finally {
    await app.stop();
  }
});

test("the command leaves a database that still has to be upgraded as it is", async () => {
  const dataDir = path.join(root, "outdated");
  const app = await startApp(dataDir);
  try {
    await setUp(app);
  } finally {
    await app.stop();
  }
  const file = path.join(dataDir, "htosho.db");
  const database = new Database(file);
  database.exec(
    "DELETE FROM schema_migrations WHERE version = (SELECT MAX(version) FROM schema_migrations)"
  );
  database.pragma("wal_checkpoint(TRUNCATE)");
  database.close();
  const before = fs.readFileSync(file);

  const { code, output } = await runCommand(dataDir, []);
  assert.equal(code, 1);
  assert.match(output, /Start H-Tosho once/);
  assert.ok(fs.readFileSync(file).equals(before));
});
