import { isString, literal, objectOf, optional, type Guard } from "./guards.js";

/** The languages a Metadata Provider can report a title in, in fallback order. */
const LANGUAGES = ["english", "romaji", "native"] as const;

/** The title language setting: which provider title H-Tosho proposes and applies. */
export const TITLE_LANGUAGES = [...LANGUAGES, "provider", "keep"] as const;
export type TitleLanguage = (typeof TITLE_LANGUAGES)[number];
export const isTitleLanguage = literal(...TITLE_LANGUAGES);

/** A work's title in each language its Metadata Provider reports one in. */
export type LanguageTitles = Partial<
  Record<(typeof LANGUAGES)[number], string>
>;
export const isLanguageTitles: Guard<LanguageTitles> = objectOf({
  english: optional(isString),
  romaji: optional(isString),
  native: optional(isString),
});

/** The reported titles, trimmed, without the languages that have none. */
export function languageTitles(
  titles: Record<keyof LanguageTitles, string | null | undefined>
): LanguageTitles {
  return Object.fromEntries(
    LANGUAGES.flatMap((language) => {
      const title = titles[language]?.trim();
      return title ? [[language, title]] : [];
    })
  );
}

/**
 * The provider title a title language asks for. Without a title in that
 * language: English, then romaji, then native, then the provider's default.
 */
export function titleInLanguage(
  meta: { title: string; titlesByLanguage?: LanguageTitles },
  language: TitleLanguage
): string {
  if (language === "provider") return meta.title;
  const titles = meta.titlesByLanguage ?? {};
  return (
    (language === "keep" ? undefined : titles[language]) ??
    LANGUAGES.map((other) => titles[other]).find(Boolean) ??
    meta.title
  );
}
