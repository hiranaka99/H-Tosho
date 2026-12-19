import type { DoujinSort, DoujinSource } from "../../lib/api/doujin";
import { offeredSort } from "../../../../server/src/contracts/doujinProviders/index";
export interface GallerySearchState {
  source: DoujinSource;
  query: string;
  searchKey: string | null;
  sort: DoujinSort;
}
export type GallerySearchAction =
  | { type: "input"; query: string }
  | { type: "commit"; query: string }
  | { type: "sort"; sort: DoujinSort }
  | { type: "replace"; state: GallerySearchState };

// oxlint-disable-next-line typescript/consistent-return -- every case of the exhaustive switch returns
export function gallerySearchReducer(
  state: GallerySearchState,
  action: GallerySearchAction
): GallerySearchState {
  switch (action.type) {
    case "input":
      return { ...state, query: action.query };
    case "commit":
      return { ...state, searchKey: action.query.trim() || null };
    // A sort the Doujin Provider does not offer (a stale session, a source
    // switch) falls back to its default order.
    case "sort":
      return { ...state, sort: offeredSort(state.source, action.sort) };
    case "replace": {
      const sort = offeredSort(action.state.source, action.state.sort);
      return sort === action.state.sort
        ? action.state
        : { ...action.state, sort };
    }
  }
}
