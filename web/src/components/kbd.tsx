import type { ReactNode } from "react";
export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd
      aria-hidden="true"
      className="hidden shrink-0 rounded border border-current/30 px-1.5 py-0.5 font-sans text-xs font-medium leading-none tabular-nums lg:inline-block pointer-coarse:hidden"
    >
      {children}
    </kbd>
  );
}
