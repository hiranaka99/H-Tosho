/** A plain JSON object (not null, not an array). */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** A database row id: a safe positive integer. */
export const isPositiveId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** Narrow an untrusted value to a member of a literal list, such as a stored status. */
export function isOneOf<const T extends readonly unknown[]>(
  values: T,
  value: unknown
): value is T[number] {
  return values.includes(value);
}

/** The `code` of a thrown Node.js system error, such as `ENOENT`. */
export function errnoCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error))
    return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

/** Parse stored or received JSON text without trusting its shape; malformed or missing text gives `undefined`. */
export function parseJson(text: string | null | undefined): unknown {
  if (text == null) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return value;
  } catch {
    return undefined;
  }
}

/** Parse JSON text that should hold an object; anything else gives `undefined`. */
export function parseJsonRecord(
  text: string | null | undefined
): Record<string, unknown> | undefined {
  const value = parseJson(text);
  return isRecord(value) ? value : undefined;
}

const FIELD_CHECKS = {
  string: (value: unknown) => typeof value === "string",
  number: (value: unknown) => typeof value === "number",
  boolean: (value: unknown) => typeof value === "boolean",
  "string | null": (value: unknown) =>
    value === null || typeof value === "string",
  "number | null": (value: unknown) =>
    value === null || typeof value === "number",
} as const;

type FieldKind = keyof typeof FIELD_CHECKS;
interface FieldTypes {
  string: string;
  number: number;
  boolean: boolean;
  "string | null": string | null;
  "number | null": number | null;
}
/** The declared shape of a row: each field name mapped to the name of its type. */
export type FieldShape = Readonly<Record<string, FieldKind>>;
export type Fields<S extends FieldShape> = { [K in keyof S]: FieldTypes[S[K]] };

/** True when `value` is an object whose declared fields all hold the declared types. */
export function hasFields<const S extends FieldShape>(
  value: unknown,
  shape: S
): value is Fields<S> {
  return (
    isRecord(value) &&
    Object.entries(shape).every(([key, kind]) => FIELD_CHECKS[kind](value[key]))
  );
}

function shapeMismatch(row: unknown, shape: FieldShape): Error {
  const record = isRecord(row) ? row : {};
  const fields = Object.entries(shape)
    .filter(([key, kind]) => !FIELD_CHECKS[kind](record[key]))
    .map(([key, kind]) => `${key} (${kind})`);
  return new Error(
    `Query row does not match its expected shape: ${fields.join(", ")}`
  );
}

/**
 * Narrow raw SQL rows to the fields their query selects. A row that does not
 * match is a schema or query bug, so it throws instead of being skipped.
 */
export function rowsOf<const S extends FieldShape>(
  rows: unknown[],
  shape: S
): Fields<S>[] {
  return rows.map((row) => {
    if (!hasFields(row, shape)) throw shapeMismatch(row, shape);
    return row;
  });
}

/** `rowsOf` for a single-row query, where no row gives `undefined`. */
export function rowOf<const S extends FieldShape>(
  row: unknown,
  shape: S
): Fields<S> | undefined {
  if (row === undefined) return undefined;
  if (!hasFields(row, shape)) throw shapeMismatch(row, shape);
  return row;
}

/** An array whose items are all strings. */
export const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** Narrow a stored value to its literal list, throwing when it is outside it. */
export function oneOf<const T extends readonly unknown[]>(
  values: T,
  value: unknown,
  label: string
): T[number] {
  if (isOneOf(values, value)) return value;
  throw new Error(`Unknown ${label}: ${JSON.stringify(value)}`);
}

/** Read one property of an untrusted value; non-objects have none. */
export function readField(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object") return undefined;
  const field: unknown = Reflect.get(value, key);
  return field;
}

/** A whole number from zero up, such as a revision or a list position. */
export const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** The trimmed, non-empty texts in an untrusted list; numbers count as their text and anything else is skipped. */
export function textList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return (value as unknown[])
    .map((item) =>
      typeof item === "string"
        ? item.trim()
        : typeof item === "number"
          ? String(item)
          : ""
    )
    .filter(Boolean);
}

/** An object whose values are all strings, such as a field-to-text map. */
export const isStringRecord = (
  value: unknown
): value is Record<string, string> =>
  isRecord(value) &&
  Object.values(value).every((item) => typeof item === "string");

/** A string or null, such as an optional text column. */
export const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === "string";
