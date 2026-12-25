import type {
  ProtectedField,
  FieldPolicy,
} from "../../../../server/src/contracts/metadata";
import { type GetRequestOptions, requestRefresh, send } from "./core";

export const fieldPolicy = (id: number, options?: GetRequestOptions) =>
  requestRefresh<FieldPolicy>(`/series/${id}/field-locks`, options);

export const saveFieldPolicy = (
  id: number,
  body: {
    lockedFields: ProtectedField[];
    expectedRevision: number;
  }
) => send<FieldPolicy>("PUT", `/series/${id}/field-locks`, body);
