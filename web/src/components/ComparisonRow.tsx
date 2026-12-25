import * as React from "react";

/** One metadata field with two of its values side by side. */
export function ComparisonRow({
  label,
  cells,
}: {
  label: React.ReactNode;
  cells: { label: string; value: React.ReactNode; note?: React.ReactNode }[];
}) {
  return (
    <div className="grid min-w-0 gap-2 py-3 sm:grid-cols-[7rem_minmax(0,1fr)_minmax(0,1fr)]">
      <dt className="text-xs font-medium">{label}</dt>
      {cells.map((cell) => (
        <dd key={cell.label} className="min-w-0">
          <span className="mb-1 block text-xs font-medium text-muted">
            {cell.label}
          </span>
          {typeof cell.value === "string" ? (
            <p className="whitespace-pre-wrap break-words text-sm [overflow-wrap:anywhere]">
              {cell.value}
            </p>
          ) : (
            cell.value
          )}
          {cell.note && <p className="mt-1 text-xs text-muted">{cell.note}</p>}
        </dd>
      ))}
    </div>
  );
}
