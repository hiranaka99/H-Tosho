import type { ComponentProps } from "react";
import { cn } from "../lib/utils";

// The explicit roles keep table semantics for rows laid out as a grid: a
// changed `display` makes some browsers drop them.
export function Table({ className, ...props }: ComponentProps<"table">) {
  return (
    <table
      role="table"
      className={cn("w-full border-collapse text-sm", className)}
      {...props}
    />
  );
}
export function TableHeader(props: ComponentProps<"thead">) {
  return <thead role="rowgroup" {...props} />;
}
export function TableBody(props: ComponentProps<"tbody">) {
  return <tbody role="rowgroup" {...props} />;
}
export function TableRow(props: ComponentProps<"tr">) {
  return <tr role="row" {...props} />;
}
export function TableHead({ className, ...props }: ComponentProps<"th">) {
  return (
    <th
      role="columnheader"
      scope="col"
      className={cn(
        "min-w-0 px-2 text-left text-xs font-medium text-muted",
        className
      )}
      {...props}
    />
  );
}
export function TableCell({ className, ...props }: ComponentProps<"td">) {
  return (
    <td role="cell" className={cn("min-w-0 px-2", className)} {...props} />
  );
}
