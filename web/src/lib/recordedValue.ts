import type { RecordedValue } from "../../../server/src/contracts/metadataHistory";
import { readField } from "../../../server/src/contracts/guards";

const asText = (item: unknown): string =>
  item === null || item === undefined
    ? ""
    : typeof item === "string"
      ? item
      : JSON.stringify(item);

export function recordedValue(cell: RecordedValue | undefined): string {
  if (!cell) return "Not captured";
  if (!cell.present) return "Field absent";
  if (cell.value === null) return "Null";
  if (cell.value === "") return "Empty text";
  if (!Array.isArray(cell.value)) return asText(cell.value);
  if (!cell.value.length) return "Empty list";
  return (cell.value as unknown[])
    .map((item) =>
      asText(readField(item, "name") ?? readField(item, "title") ?? item)
    )
    .join(", ");
}
