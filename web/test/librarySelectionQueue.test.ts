import assert from "node:assert/strict";
import { test } from "node:test";
import { createLibrarySelectionQueue } from "../src/lib/librarySelectionQueue.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A queue over a stand-in query cache, whose saves wait until the test answers them. */
function harness(initial: number[]) {
  let cached: number[] | undefined = initial;
  const saves: {
    libraryIds: number[];
    gate: ReturnType<typeof deferred<number[]>>;
  }[] = [];
  const errors: Error[] = [];
  const queue = createLibrarySelectionQueue({
    getCurrent: () => cached,
    setSelection: (libraryIds) => {
      cached = libraryIds;
    },
    save: (libraryIds) => {
      const gate = deferred<number[]>();
      saves.push({ libraryIds: [...libraryIds], gate });
      return gate.promise;
    },
    onError: (error) => errors.push(error),
  });
  /** Answer the oldest unanswered save as the server would, then let the queue react. */
  const answer = async (index: number, outcome: "saved" | Error) => {
    const save = saves[index];
    if (outcome === "saved") save.gate.resolve(save.libraryIds);
    else save.gate.reject(outcome);
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { queue, saves, errors, answer, selection: () => cached };
}

const sorted = (ids: number[] | undefined) =>
  (ids ?? []).toSorted((a, b) => a - b);

test("a tick shows at once and is saved", async () => {
  const { queue, saves, answer, selection, errors } = harness([]);

  queue.toggle(1);

  assert.deepEqual(selection(), [1]);
  assert.deepEqual(
    saves.map((save) => save.libraryIds),
    [[1]]
  );
  await answer(0, "saved");
  assert.deepEqual(selection(), [1]);
  assert.deepEqual(errors, []);
});

test("ticks made while a save is pending show at once and are saved together, one save at a time", async () => {
  const { queue, saves, answer, selection } = harness([]);

  queue.toggle(1);
  queue.toggle(2);
  queue.toggle(3);

  assert.deepEqual(selection(), [1, 2, 3]);
  // The first save is still pending: nothing else is sent yet.
  assert.equal(saves.length, 1);
  await answer(0, "saved");
  // The server's answer does not hide the ticks made since.
  assert.deepEqual(sorted(selection()), [1, 2, 3]);
  assert.deepEqual(
    saves.map((save) => sorted(save.libraryIds)),
    [[1], [1, 2, 3]]
  );
  await answer(1, "saved");
  assert.deepEqual(sorted(selection()), [1, 2, 3]);
  assert.equal(saves.length, 2);
});

test("repeated ticks of one library keep the latest choice", async () => {
  const { queue, saves, answer, selection } = harness([]);

  queue.toggle(1);
  queue.toggle(1);
  queue.toggle(1);
  queue.toggle(1);

  assert.deepEqual(selection(), []);
  await answer(0, "saved");
  assert.deepEqual(
    saves.map((save) => save.libraryIds),
    [[1], []]
  );
  await answer(1, "saved");
  assert.deepEqual(selection(), []);

  queue.toggle(2);
  queue.toggle(2);
  queue.toggle(2);
  await answer(2, "saved");
  // Already saved as chosen: nothing more to send.
  assert.deepEqual(
    saves.slice(2).map((save) => save.libraryIds),
    [[2]]
  );
  assert.deepEqual(selection(), [2]);
});

test("a failed save undoes only its own change, keeps the ticks made since, and reports the error", async () => {
  const { queue, saves, answer, selection, errors } = harness([5]);

  queue.toggle(1);
  queue.toggle(2);
  await answer(0, new Error("Server unavailable"));

  assert.deepEqual(
    errors.map((error) => error.message),
    ["Server unavailable"]
  );
  assert.deepEqual(sorted(selection()), [2, 5]);
  assert.deepEqual(sorted(saves[1]?.libraryIds), [2, 5]);
  await answer(1, "saved");
  assert.deepEqual(sorted(selection()), [2, 5]);
});

test("a failed save with nothing ticked since returns to what was saved", async () => {
  const { queue, answer, selection, saves } = harness([5]);

  queue.toggle(5);
  await answer(0, "saved");
  queue.toggle(1);
  await answer(1, new Error("Server unavailable"));

  assert.deepEqual(selection(), []);
  assert.equal(saves.length, 2);
});

test("a tick before the saved libraries load is ignored", () => {
  const queue = createLibrarySelectionQueue({
    getCurrent: () => undefined,
    setSelection: () => assert.fail("nothing to show"),
    save: () => assert.fail("nothing to save"),
    onError: () => {},
  });
  queue.toggle(1);
});
