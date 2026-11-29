import type { KavitaLibrary, KavitaSeries } from "../../src/kavita/types.js";

/** A Kavita series DTO, defaulting the fields a test does not exercise. */
export function kavitaSeries(
  fields: Pick<KavitaSeries, "id" | "libraryId" | "name"> &
    Partial<KavitaSeries>
): KavitaSeries {
  return { slug: `series-${fields.id}`, bookCount: 1, ...fields };
}

/** A Kavita library DTO, defaulting the fields a test does not exercise. */
export function kavitaLibrary(
  fields: Pick<KavitaLibrary, "id" | "name"> & Partial<KavitaLibrary>
): KavitaLibrary {
  return { monitor: true, mediaFormat: "manga", ...fields };
}
