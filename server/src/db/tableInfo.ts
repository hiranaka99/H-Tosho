import type Database from "better-sqlite3";
import { getTableColumns, type Table } from "drizzle-orm";
import { isRecord, rowsOf } from "../contracts/guards.js";

export const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** Parse a SQLite UTC timestamp (`YYYY-MM-DD HH:MM:SS`) or ISO string into epoch ms (NaN if invalid). */
export const parseSqliteUtcMs = (value: string): number =>
  Date.parse(value.includes("T") ? value : `${value.replace(" ", "T")}Z`);

/** The column names a table has right now; empty when the table does not exist. */
export function tableColumns(
  sqlite: Database.Database,
  table: string
): Set<string> {
  return new Set(
    rowsOf(sqlite.prepare(`PRAGMA table_info(${quote(table)})`).all(), {
      name: "string",
    }).map((column) => column.name)
  );
}

/** Add columns introduced after a table was first created, unless they are already there. */
export function addColumns(
  sqlite: Database.Database,
  table: string,
  definitions: Record<string, string>
): void {
  const existing = tableColumns(sqlite, table);
  for (const [column, definition] of Object.entries(definitions)) {
    if (existing.has(column)) continue;
    sqlite.exec(
      `ALTER TABLE ${quote(table)} ADD COLUMN ${quote(column)} ${definition}`
    );
  }
}

/**
 * True when a stored copy of a row fits `table`'s columns, so it can be
 * inserted again. A column the copy lacks (one added after it was stored)
 * must be nullable or have a default.
 */
export function isTableRow<T extends Table>(
  table: T,
  value: unknown
): value is T["$inferInsert"] {
  if (!isRecord(value)) return false;
  return Object.entries(getTableColumns(table)).every(([key, column]) => {
    const field = value[key];
    if (field === undefined) return !column.notNull || column.hasDefault;
    if (field === null) return !column.notNull;
    return typeof field === column.dataType;
  });
}
