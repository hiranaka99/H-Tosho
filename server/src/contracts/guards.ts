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
export const isStringArray = (value: unknown): value is string[] => {
  if (!Array.isArray(value)) return false;
  const items: unknown[] = value;
  for (let i = 0; i < items.length; i++) {
    if (typeof items[i] !== "string") return false;
  }
  return true;
};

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
): value is Record<string, string> => {
  if (!isRecord(value)) return false;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (typeof value[key] !== "string") return false;
  }
  return true;
};

/** A string or null, such as an optional text column. */
export const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

/**
 * A type guard. Guards built by the combinators below also take a `trail`:
 * on a mismatch they prepend the path of the failing field to it, so a caller
 * can say where an untrusted value went wrong (see `mismatchPath`).
 */
export type Guard<T> = (value: unknown, trail?: string[]) => value is T;
/** The type a guard narrows to. */
export type Guarded<G> = G extends Guard<infer T> ? T : never;

export const isString = (value: unknown): value is string =>
  typeof value === "string";
/** A finite number (JSON has no NaN or Infinity). */
export const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
export const isBoolean = (value: unknown): value is boolean =>
  typeof value === "boolean";
/** Accepts anything: for fields that are passed on without being read. */
export const isUnknown = (_value: unknown): _value is unknown => true;

/** The guarded type, or `null`. */
export function nullable<T>(guard: Guard<T>): Guard<T | null> {
  return (value, trail): value is T | null =>
    value === null || guard(value, trail);
}

/** The guarded type, or absent. In `objectOf`, such a field becomes optional. */
export function optional<T>(guard: Guard<T>): Guard<T | undefined> {
  return (value, trail): value is T | undefined =>
    value === undefined || guard(value, trail);
}

/** The guarded type, `null`, or absent: an external field that may be left out or sent empty. */
export function maybe<T>(guard: Guard<T>): Guard<T | null | undefined> {
  return optional(nullable(guard));
}

/** One of the listed literal values. */
export function literal<const T extends readonly (string | number | boolean)[]>(
  ...values: T
): Guard<T[number]> {
  return (value): value is T[number] => isOneOf(values, value);
}

/** An array whose items all pass `guard`. */
export function arrayOf<T>(guard: Guard<T>): Guard<T[]> {
  return (value, trail): value is T[] => {
    if (!Array.isArray(value)) return false;
    const items: unknown[] = value;
    for (let i = 0; i < items.length; i++) {
      if (!guard(items[i], trail)) {
        trail?.unshift(`[${i}]`);
        return false;
      }
    }
    return true;
  };
}

type GuardShape = Readonly<Record<string, Guard<unknown>>>;
type OptionalKeys<S extends GuardShape> = {
  [K in keyof S]: unknown extends Guarded<S[K]>
    ? never
    : undefined extends Guarded<S[K]>
      ? K
      : never;
}[keyof S];
/**
 * The object type a shape describes. Fields whose guard accepts `undefined`
 * are optional, except `unknown` ones, which stay present but untyped.
 */
export type ShapeOf<S extends GuardShape> = {
  [K in Exclude<keyof S, OptionalKeys<S>>]: Guarded<S[K]>;
} & { [K in OptionalKeys<S>]?: Guarded<S[K]> };

/**
 * An object whose listed fields pass their guards. Unlisted fields are allowed
 * and kept: the value is narrowed, never copied, so it can be passed on whole.
 */
export function objectOf<const S extends GuardShape>(
  shape: S
): Guard<ShapeOf<S>> {
  const keys = Object.keys(shape);
  const guards = keys.map((key) => shape[key]);
  return (value, trail): value is ShapeOf<S> => {
    if (!isRecord(value)) return false;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (!guards[i](value[key], trail)) {
        trail?.unshift(key);
        return false;
      }
    }
    return true;
  };
}

/** An object used as a map: every value passes `guard`. */
export function recordOf<T>(guard: Guard<T>): Guard<Record<string, T>> {
  return (value, trail): value is Record<string, T> => {
    if (!isRecord(value)) return false;
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      if (!guard(value[key], trail)) {
        trail?.unshift(key);
        return false;
      }
    }
    return true;
  };
}

/** A value that passes any of the guards, such as one member of a tagged union. */
export function anyOf<const G extends readonly Guard<unknown>[]>(
  ...guards: G
): Guard<Guarded<G[number]>> {
  return (value): value is Guarded<G[number]> =>
    guards.some((guard) => guard(value));
}

/** Where `value` fails `guard`, as a field path (`items[1].title`); `undefined` when it passes. */
export function mismatchPath(
  guard: Guard<unknown>,
  value: unknown
): string | undefined {
  const trail: string[] = [];
  if (guard(value, trail)) return undefined;
  if (!trail.length) return "(root)";
  return trail.join(".").replaceAll(".[", "[");
}
