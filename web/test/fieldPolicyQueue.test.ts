import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  FieldPolicy,
  ProtectedField,
} from "../../server/src/contracts/metadata.js";
import { createFieldPolicyQueue } from "../src/lib/fieldPolicyQueue.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("optimistically updates immediately and chains rapid sequential toggles with server-confirmed revisions", async () => {
  let cached: FieldPolicy | undefined = {
    lockedFields: [],
    revision: 1,
  };
  const requests: {
    lockedFields: ProtectedField[];
    expectedRevision: number;
    gate: ReturnType<typeof deferred<FieldPolicy>>;
  }[] = [];
  let settledCount = 0;
  const errors: Error[] = [];

  const queue = createFieldPolicyQueue({
    getCurrent: () => cached,
    setPolicy: (next) => {
      cached = next;
    },
    save: (lockedFields, expectedRevision) => {
      const gate = deferred<FieldPolicy>();
      requests.push({
        lockedFields: [...lockedFields],
        expectedRevision,
        gate,
      });
      return gate.promise;
    },
    onSettled: () => {
      settledCount++;
    },
    onError: (err) => {
      errors.push(err);
    },
  });

  // Three rapid toggles before the first response arrives.
  queue.toggle("summary");
  assert.deepEqual(cached?.lockedFields, ["summary"]);
  queue.toggle("tags");
  assert.deepEqual(cached?.lockedFields, ["summary", "tags"]);
  queue.toggle("cover");
  assert.deepEqual(cached?.lockedFields, ["summary", "tags", "cover"]);

  // Only the first request is in flight with revision 1.
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].lockedFields, ["summary"]);
  assert.equal(requests[0].expectedRevision, 1);

  // First response arrives (revision 2): does NOT clobber newer optimistic toggles.
  requests[0].gate.resolve({
    lockedFields: ["summary"],
    revision: 2,
  });
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(cached?.lockedFields, ["summary", "tags", "cover"]);
  assert.equal(cached?.revision, 2);
  assert.equal(settledCount, 0);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].lockedFields, ["summary", "tags"]);
  assert.equal(requests[1].expectedRevision, 2);

  // Second response arrives (revision 3): sends third request with revision 3.
  requests[1].gate.resolve({
    lockedFields: ["summary", "tags"],
    revision: 3,
  });
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2].lockedFields, ["summary", "tags", "cover"]);
  assert.equal(requests[2].expectedRevision, 3);

  const flushed = queue.flush();
  // Third response arrives (revision 4): drains queue, writes authoritative policy, settles.
  requests[2].gate.resolve({
    lockedFields: ["summary", "tags", "cover"],
    revision: 4,
  });
  await flushed;

  assert.deepEqual(cached, {
    lockedFields: ["summary", "tags", "cover"],
    revision: 4,
  });
  assert.equal(settledCount, 1);
  assert.equal(errors.length, 0);
});

test("rolls back optimistic state, drops queued saves, and rejects flush on conflict or error", async () => {
  let cached: FieldPolicy | undefined = {
    lockedFields: ["title"],
    revision: 5,
  };
  const requests: ReturnType<typeof deferred<FieldPolicy>>[] = [];
  const errors: string[] = [];

  const queue = createFieldPolicyQueue({
    getCurrent: () => cached,
    setPolicy: (next) => {
      cached = next;
    },
    save: () => {
      const gate = deferred<FieldPolicy>();
      requests.push(gate);
      return gate.promise;
    },
    onSettled: () => {},
    onError: (err) => {
      errors.push(err.message);
    },
  });

  queue.toggle("summary");
  queue.toggle("tags");
  assert.deepEqual(cached?.lockedFields, ["title", "summary", "tags"]);

  const flushPromise = queue.flush();
  requests[0].reject(new Error("409 Conflict: policy revision changed"));

  await assert.rejects(flushPromise, /409 Conflict/);
  assert.equal(
    requests.length,
    1,
    "queued toggle must not be sent after failure"
  );
  assert.deepEqual(cached, {
    lockedFields: ["title"],
    revision: 5,
  });
  assert.deepEqual(errors, ["409 Conflict: policy revision changed"]);
});
