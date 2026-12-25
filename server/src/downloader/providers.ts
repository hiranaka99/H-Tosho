import { hitomiProvider } from "./hitomi.js";
import { nhentaiProvider } from "./nhentai.js";
import { ehentaiProvider } from "./ehentai.js";
import type { DoujinProvider } from "./types.js";
import { isDoujinSource, type DoujinSource } from "../contracts/doujin.js";

/** Registry of all supported doujinshi sources. */
export const doujinProviders: Record<DoujinSource, DoujinProvider> = {
  hitomi: hitomiProvider,
  nhentai: nhentaiProvider,
  ehentai: ehentaiProvider,
};

export function getDoujinProvider(source: string): DoujinProvider | null {
  return isDoujinSource(source) ? doujinProviders[source] : null;
}
