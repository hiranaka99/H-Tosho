import {
  isFieldPolicy,
  type ProtectedField,
} from "../../../../server/src/contracts/metadata";
import { type RequestSignalOption, request, requestRefresh } from "./core";

export const fieldPolicy = (id: number, options?: RequestSignalOption) =>
  requestRefresh(isFieldPolicy, `/series/${id}/field-locks`, options);

export const saveFieldPolicy = (
  id: number,
  body: {
    lockedFields: ProtectedField[];
    expectedRevision: number;
  }
) =>
  request(isFieldPolicy, `/series/${id}/field-locks`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
