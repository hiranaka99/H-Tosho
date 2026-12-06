import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { readJson } from "./helpers/json.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-providers-"));
process.env.HTOSHO_DATA_DIR = dataDir;

// Dynamic imports are required here: the DB module snapshots HTOSHO_DATA_DIR at module load.
const { closeDb, initDb } = await import("../src/db/index.js");
const { api } = await import("../src/routes/api.js");

initDb();
after(() => {
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function put(id: string, body: unknown) {
  return api.request(`/providers/${id}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("saving Metadata Provider credentials answers with the updated provider", async () => {
  const response = await put("myanimelist", {
    credentials: { clientId: "client-123" },
  });
  assert.equal(response.status, 200);
  const body = await readJson(response);
  assert.equal(body.ok, true);
  assert.equal(body.provider.id, "myanimelist");
  assert.equal(body.provider.hasCredentials, true);
  assert.deepEqual(body.provider.credentials, { clientId: "client-123" });
  assert.deepEqual(body.provider.credentialFields, [
    { key: "clientId", label: "Client ID" },
  ]);

  // The reply matches what a full providers read would show for that entry.
  const list = await readJson(await api.request("/providers"));
  assert.deepEqual(
    list.find((p: { id: string }) => p.id === "myanimelist"),
    body.provider
  );
});

test("turning a Metadata Provider off answers with its new state and keeps its credentials", async () => {
  const response = await put("myanimelist", { enabled: false });
  assert.equal(response.status, 200);
  const body = await readJson(response);
  assert.equal(body.provider.enabled, false);
  assert.deepEqual(body.provider.credentials, { clientId: "client-123" });
});

test("clearing Metadata Provider credentials reports no saved credentials", async () => {
  const body = await readJson(
    await put("myanimelist", { credentials: { clientId: "" } })
  );
  assert.equal(body.provider.hasCredentials, false);
});
