/**
 * The command that replaces a forgotten password (see the README's
 * troubleshooting section). It only needs the database, so it works whether or
 * not the server is running, and from the image's files as well as from an
 * in-app update's.
 */
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { closeDb, DATA_DIR, openDbAsIs } from "./db/index.js";
import {
  credentials,
  parseCredentialsInput,
  storeCredentials,
} from "./services/auth.js";
import { errMsg } from "./lib/errors.js";

/** Why the command stopped; the password is then unchanged. */
class ResetError extends Error {}

/** Ask for each answer in turn without showing what is typed. */
async function withHiddenPrompts<T>(
  use: (ask: (prompt: string) => Promise<string>) => Promise<T>
): Promise<T> {
  // Without a terminal to switch off, the shell would show the password.
  if (!process.stdin.isTTY)
    throw new ResetError("Run this command in an interactive terminal.");
  const reader = createInterface({
    input: process.stdin,
    // readline repeats every key here, so none of it may reach the screen.
    output: new Writable({ write: (_chunk, _encoding, done) => done() }),
    terminal: true,
    // Otherwise the up arrow would fill in the first answer as the second.
    historySize: 0,
  });
  const cancelled = new Promise<never>((_resolve, reject) => {
    reader.once("close", () => reject(new ResetError("Cancelled.")));
  });
  cancelled.catch(() => {}); // also closed once the answers are in
  try {
    return await use(async (prompt) => {
      process.stdout.write(prompt);
      const answer = new Promise<string>((resolve) => {
        reader.question("", resolve);
      });
      try {
        return await Promise.race([answer, cancelled]);
      } finally {
        process.stdout.write("\n");
      }
    });
  } finally {
    reader.close();
    // Closing from Ctrl+C can leave the input being read, and the command running.
    process.stdin.destroy();
  }
}

async function resetPassword(): Promise<void> {
  const database = openDbAsIs();
  if (database === "outdated")
    throw new ResetError(
      "This version of H-Tosho has not upgraded the database yet. Start H-Tosho once, then run this command again."
    );
  const account = database === "open" ? credentials() : null;
  if (!account)
    throw new ResetError(
      `There is no H-Tosho account in ${DATA_DIR} yet. Open H-Tosho in a browser to create one, or set HTOSHO_DATA_DIR if its data is in another folder.`
    );

  const password = await withHiddenPrompts(async (ask) => {
    console.log(
      `Set a new password for the H-Tosho user "${account.username}".`
    );
    const input = parseCredentialsInput(
      account.username,
      await ask("New password: ")
    );
    if ("error" in input) throw new ResetError(`${input.error}.`);
    if ((await ask("Repeat the new password: ")) !== input.password)
      throw new ResetError("The passwords do not match.");
    return input.password;
  });
  if (!(await storeCredentials(account.username, password, account)))
    throw new ResetError(
      "The account was changed while this command was running. Run it again."
    );
  console.log(
    "The password was changed and every browser was signed out. Restart H-Tosho now, then sign in with the new password."
  );
}

try {
  await resetPassword();
} catch (error) {
  console.error(errMsg(error));
  console.error("The password was not changed.");
  process.exitCode = 1;
} finally {
  closeDb();
}
