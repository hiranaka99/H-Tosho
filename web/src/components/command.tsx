import { Command } from "cmdk";
import { InputGroup } from "./input-group";
import type { ReactNode } from "react";
export function SearchList({
  label,
  children,
  empty,
}: {
  label: string;
  children: ReactNode;
  empty: string;
}) {
  return (
    <Command
      label={label}
      loop
      className="flex min-h-0 flex-col [&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-2 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:text-muted [&_[cmdk-item]]:flex [&_[cmdk-item]]:min-h-11 [&_[cmdk-item]]:cursor-pointer [&_[cmdk-item]]:items-center [&_[cmdk-item]]:rounded-lg [&_[cmdk-item]]:px-3 [&_[cmdk-item]]:text-sm [&_[cmdk-item][aria-selected=true]]:bg-primary/10 [&_[cmdk-item][aria-selected=true]]:text-primary"
    >
      <InputGroup className="mx-1 mb-1 shrink-0">
        <Command.Input
          className="ui-field h-11 rounded-lg text-base placeholder:text-muted lg:text-sm"
          placeholder={label}
        />
      </InputGroup>
      <Command.List className="min-h-0 overflow-y-auto overscroll-contain p-1 [&_[cmdk-group]+[cmdk-group]]:mt-1 [&_[cmdk-group]+[cmdk-group]]:border-t [&_[cmdk-group]+[cmdk-group]]:border-border">
        <Command.Empty className="px-3 py-6 text-sm text-muted">
          {empty}
        </Command.Empty>
        {children}
      </Command.List>
    </Command>
  );
}
export const Result = Command.Item;
export const ResultGroup = Command.Group;
