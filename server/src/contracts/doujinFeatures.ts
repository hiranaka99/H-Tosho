import { literal } from "./guards.js";

/** Whether the user wants the doujinshi features; `unanswered` works like `off` until they say. */
export type DoujinFeatures = "unanswered" | "on" | "off";

export const isDoujinFeatures = literal("unanswered", "on", "off");
