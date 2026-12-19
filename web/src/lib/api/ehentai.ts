import type { EhentaiSite } from "../../../../server/src/contracts/doujin";
import {
  type EhentaiSessionInput,
  isEhentaiAccountView,
} from "../../../../server/src/contracts/ehentai";
import { type RequestSignalOption, request, requestGet } from "./core";
import { isTestEhentaiAccountReply } from "./responses/ehentai";

export type {
  EhentaiAccountView,
  EhentaiSessionInput,
  EhentaiSiteAccess,
} from "../../../../server/src/contracts/ehentai";

/** Public account view — never contains cookie values. */
export const ehentaiAccount = (options?: RequestSignalOption) =>
  requestGet(isEhentaiAccountView, "/settings/ehentai", options);

/** Save/replace the stored session. `expectedRevision` guards against concurrent saves.
 *  Omit `session` (with a saved account) to change only the site. */
export const saveEhentaiAccount = (body: {
  site?: EhentaiSite;
  session?: EhentaiSessionInput;
  expectedRevision: number;
}) =>
  request(isEhentaiAccountView, "/settings/ehentai", {
    method: "PUT",
    body: JSON.stringify(body),
  });

/** Test access with the saved account, or a draft session (which is never stored). */
export const testEhentaiAccount = (
  mode: "saved" | "draft",
  session?: EhentaiSessionInput
) =>
  request(isTestEhentaiAccountReply, "/settings/ehentai/test", {
    method: "POST",
    body: JSON.stringify({ mode, ...(session ? { session } : {}) }),
  });

export const removeEhentaiAccount = (expectedRevision: number) =>
  request(isEhentaiAccountView, "/settings/ehentai", {
    method: "DELETE",
    body: JSON.stringify({ expectedRevision }),
  });
