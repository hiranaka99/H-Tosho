/** Counts in sentences, worded once for the web and the Task log. Pure module. */

/** A count with its noun: "1 artist", "3 artists". */
export const countOf = (count: number, one: string, many: string = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

/** Why files in a series' folder are left alone, for a sentence about `count` of them. */
export const notListedReason = (count: number) =>
  `because Kavita does not list ${count === 1 ? "it" : "them"} under this series`;
