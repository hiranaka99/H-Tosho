import test from "node:test";
import assert from "node:assert/strict";
import { matchedRow, seriesRow } from "./e2e/fixtures";
import { seriesActions } from "../src/pages/libraries/seriesActions";
test("Series actions use the current target and gate providers, match and deletion", () => {
  const writes: number[] = [];
  const record = ({ id }: { id: number }) => {
    writes.push(id);
  };
  const commands = {
    preview: record,
    edit: record,
    unmatch: record,
    deleteArchive: record,
    deleteFiles: record,
    findBetter: record,
    artist: record,
  };
  const row = seriesRow({ id: 82, name: "Archive" });
  const plain = seriesActions(row, false, false, commands, () => {});
  assert.deepEqual(
    plain.map((i) => i.label),
    ["Preview pages", "Edit ComicInfo.xml", "Delete one file", "Delete files"]
  );
  const enabled = seriesActions(row, true, false, commands, () => {});
  assert.equal(enabled.length, plain.length + 1);
  const all = seriesActions(
    matchedRow({ ...row, providerId: "anilist", artists: ["Artist"] }),
    true,
    true,
    commands,
    () => {}
  );
  assert.ok(all.some((item) => item.heading === "More by this artist"));
  assert.ok(all.some((item) => item.label === "Unmatch series"));
  assert.deepEqual(
    all.filter((i) => i.disabled).map((i) => i.label),
    ["Delete one file", "Delete files"]
  );
  assert.deepEqual(writes, []);
  all.find((item) => item.label === "Find better editions")?.run();
  assert.deepEqual(writes, [82]);
});
