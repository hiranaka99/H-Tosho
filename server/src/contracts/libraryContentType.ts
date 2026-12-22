import { literal } from "./guards.js";

export const LIBRARY_CONTENT_TYPES = [
  "automatic",
  "manga",
  "light-novel",
] as const;
export type LibraryContentType = (typeof LIBRARY_CONTENT_TYPES)[number];
export const isLibraryContentType = literal(...LIBRARY_CONTENT_TYPES);
