import type { ReactNode } from "react";
export function Kbd({
  children,
  decorative = true,
}: {
  children: ReactNode;
  /** True for decorative shortcut badges inside buttons; set false in instructional prose. */
  decorative?: boolean;
}) {
  return (
    <kbd
      aria-hidden={decorative ? "true" : undefined}
      className="hidden shrink-0 rounded border border-current/30 px-1.5 py-0.5 font-sans text-xs font-medium leading-none tabular-nums lg:inline-block pointer-coarse:hidden"
    >
      {children}
    </kbd>
  );
}
