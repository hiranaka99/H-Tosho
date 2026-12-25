import "./helpers/dataDir.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readJson } from "./helpers/json.js";

const { initDb } = await import("../src/db/index.js");
const { api } = await import("../src/routes/api.js");

initDb();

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
