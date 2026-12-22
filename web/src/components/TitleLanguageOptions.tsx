import {
  TITLE_LANGUAGES,
  type TitleLanguage,
} from "../../../server/src/contracts/titleLanguage";

const labels: Record<TitleLanguage, string> = {
  english: "English",
  romaji: "Romaji",
  native: "Native",
  provider: "Provider's default",
  keep: "Keep current title",
};

export function TitleLanguageOptions() {
  return TITLE_LANGUAGES.map((language) => (
    <option key={language} value={language}>
      {labels[language]}
    </option>
  ));
}
