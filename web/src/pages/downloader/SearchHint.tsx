/**
 * One short syntax line for every search scope, tied to its input with
 * aria-describedby. `tagFilters` adds the tag filters every source shares in
 * All sources; on its own, each source has its own.
 */
export function SearchHint({
  id,
  tagFilters = false,
}: {
  id: string;
  tagFilters?: boolean;
}) {
  return (
    <p id={id} className="break-words text-xs text-muted">
      Filters: artist:, group:, parody:, character:, language:
      {tagFilters ? ", tag:, female:, male:" : ""} · “quoted phrase” · -exclude
    </p>
  );
}
