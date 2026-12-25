import type { EhentaiSite } from "../../../../server/src/contracts/doujin";
import type {
  EhentaiSessionInput,
  EhentaiAccountView,
} from "../../../../server/src/contracts/ehentai";
import type { TestEhentaiAccountReply } from "../../../../server/src/contracts/replies";
import { type GetRequestOptions, requestGet, send } from "./core";

export type {
  EhentaiAccountView,
  EhentaiSessionInput,
  EhentaiSiteAccess,
} from "../../../../server/src/contracts/ehentai";

/** Public account view — never contains cookie values. */
export const ehentaiAccount = (options?: GetRequestOptions) =>
  requestGet<EhentaiAccountView>("/settings/ehentai", options);

/** Save/replace the stored session. `expectedRevision` guards against concurrent saves.
 *  Omit `session` (with a saved account) to change only the site. */
export const saveEhentaiAccount = (body: {
  site?: EhentaiSite;
  session?: EhentaiSessionInput;
  expectedRevision: number;
}) => send<EhentaiAccountView>("PUT", "/settings/ehentai", body);

/** Test access with the saved account, or a draft session (which is never stored). */
export const testEhentaiAccount = (
  mode: "saved" | "draft",
  session?: EhentaiSessionInput
) =>
  send<TestEhentaiAccountReply>("POST", "/settings/ehentai/test", {
    mode,
    ...(session ? { session } : {}),
  });

export const removeEhentaiAccount = (expectedRevision: number) =>
  send<EhentaiAccountView>("DELETE", "/settings/ehentai", { expectedRevision });
