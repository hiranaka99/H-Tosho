import type { RecordedValue } from "../../../server/src/contracts/metadataHistory";
import { readField } from "../../../server/src/contracts/guards";

export function recordedValue(cell: RecordedValue | undefined): string {
  if (!cell) return "Not captured";
  if (!cell.present) return "Field absent";
  if (cell.value === null) return "Null";
  if (cell.value === "") return "Empty text";
  if (Array.isArray(cell.value))
    return cell.value.length
      ? (cell.value as unknown[])
          .map((item) => {
            const val =
              typeof item === "object" && item !== null
                ? (readField(item, "name") ?? readField(item, "title") ?? item)
                : item;
            return val === null || val === undefined
              ? ""
              : typeof val === "string" ||
                  typeof val === "number" ||
                  typeof val === "boolean"
                ? String(val)
                : (JSON.stringify(val) ?? "");
          })
          .join(", ")
      : "Empty list";
  return typeof cell.value === "string" ||
    typeof cell.value === "number" ||
    typeof cell.value === "boolean"
    ? String(cell.value)
    : (JSON.stringify(cell.value) ?? "");
}
