import { errorMessage } from "./utils";

export interface ComicInfoDraft {
  values: Record<string, string>;
  originalValues: Record<string, string>;
  /** Tags the file had when it was opened that a text field can edit. */
  fileFields: string[];
  /** Why the file's XML could not be read; blocks saving over it. */
  error: string | null;
}

/**
 * Read the text fields of a ComicInfo.xml. Nested elements such as Pages are
 * left out. The last of a repeated tag counts, as when the server reads it.
 */
function readValues(xml: string): Record<string, string> {
  const document = new DOMParser().parseFromString(xml, "application/xml");
  if (
    document.querySelector("parsererror") ||
    document.documentElement?.tagName !== "ComicInfo"
  )
    throw new Error(
      "This archive's ComicInfo.xml is not valid XML with a single ComicInfo root element, so it cannot be edited here."
    );
  const values: Record<string, string> = {};
  for (const element of document.documentElement.children)
    if (!element.children.length)
      values[element.tagName] = element.textContent ?? "";
  return values;
}

export function createComicInfoDraft(xml: string | null): ComicInfoDraft {
  try {
    const values = xml === null ? {} : readValues(xml);
    return {
      values,
      originalValues: values,
      fileFields: Object.keys(values),
      error: null,
    };
  } catch (error) {
    return {
      values: {},
      originalValues: {},
      fileFields: [],
      error: errorMessage(error),
    };
  }
}

export function editComicInfoField(
  draft: ComicInfoDraft,
  field: string,
  value: string
): ComicInfoDraft {
  if (draft.error) return draft;
  return {
    ...draft,
    // A blank value removes the tag, so typed spaces do not count as a change.
    values: { ...draft.values, [field]: value.trim() ? value : "" },
  };
}

export function changedComicInfoFields(draft: ComicInfoDraft): string[] {
  return Object.keys(draft.values).filter(
    (field) => draft.values[field] !== (draft.originalValues[field] ?? "")
  );
}
