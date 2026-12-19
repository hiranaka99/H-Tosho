import { isEhentaiSiteAccess } from "../../../../../server/src/contracts/ehentai";
import {
  isBoolean,
  isString,
  objectOf,
} from "../../../../../server/src/contracts/guards";

export const isTestEhentaiAccountReply = objectOf({
  eHentai: isEhentaiSiteAccess,
  exHentai: isEhentaiSiteAccess,
  testedAt: isString,
  saved: isBoolean,
});
