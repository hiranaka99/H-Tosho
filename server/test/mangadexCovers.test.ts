import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SeriesCoverSelection,
  VolumeCoverSelection,
} from "../src/providers/mangadexCovers.js";

test("volume covers ignore incomplete rows and invalid volumes but keep positive fractions", () => {
  const covers = new VolumeCoverSelection();
  covers.addPage([
    { id: "missing" },
    { id: "no-volume", attributes: { fileName: "main.jpg" } },
    { id: "no-file", attributes: { volume: 1 } },
    { id: "empty-file", attributes: { volume: 2, fileName: "" } },
    ...[null, "", 0, -1, "extra", "Infinity"].map((volume) => ({
      id: String(volume),
      attributes: { volume, fileName: "invalid.jpg" },
    })),
    { id: "extra", attributes: { volume: "1.5", fileName: "extra.jpg" } },
  ]);
  assert.deepEqual(covers.files(), [{ number: 1.5, fileName: "extra.jpg" }]);
});

function cover(
  volume: number,
  locale: string,
  updatedAt: string,
  fileName: string
) {
  return { id: fileName, attributes: { volume, locale, updatedAt, fileName } };
}

test("language outranks date across pages, and the first exact tie wins", () => {
  const covers = new VolumeCoverSelection();
  covers.addPage([
    cover(3, "de", "2024", "older.jpg"),
    cover(2, "JA", "2024", "japanese.jpg"),
    cover(1, "ja", "2025", "newer-ja.jpg"),
    cover(1, "EN", "2022", "first-en.jpg"),
  ]);
  covers.addPage([
    cover(1, "en", "2022", "another-en.jpg"),
    cover(2, "fr", "2025", "newer-fr.jpg"),
    cover(3, "es", "2025", "newer.jpg"),
  ]);
  assert.deepEqual(covers.files(), [
    { number: 1, fileName: "first-en.jpg" },
    { number: 2, fileName: "japanese.jpg" },
    { number: 3, fileName: "newer.jpg" },
  ]);
});

test("batched previews rank Volume 1 separately per manga and report later volumes for paging", () => {
  const covers = new SeriesCoverSelection(["a", "b"]);
  const a = [{ type: "manga", id: "a" }];
  const b = [{ type: "manga", id: "b" }];
  const first = covers.addPage([
    { ...cover(1, "ja", "2024", "a-ja.jpg"), relationships: a },
    { ...cover(1, "ja", "2024", "b-ja.jpg"), relationships: b },
    cover(1, "en", "2026", "unattributed.jpg"),
    { id: "no-file", attributes: { volume: 5 } },
  ]);
  assert.equal(first, 1);
  const second = covers.addPage([
    { ...cover(1, "en", "2023", "a-en.jpg"), relationships: a },
    { ...cover(2, "en", "2025", "b-vol2.jpg"), relationships: b },
  ]);
  assert.equal(second, 2);
  assert.equal(covers.fileName("a"), "a-en.jpg");
  assert.equal(covers.fileName("b"), "b-ja.jpg");
});
