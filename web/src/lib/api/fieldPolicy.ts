import type {
  ProtectedField,
  FieldPolicy,
} from "../../../../server/src/contracts/metadata";
import { type RequestSignalOption, request, requestRefresh } from "./core";

export const fieldPolicy = (id: number, options?: RequestSignalOption) =>
  requestRefresh<FieldPolicy>(`/series/${id}/field-locks`, options);

export const saveFieldPolicy = (
  id: number,
  body: {
    lockedFields: ProtectedField[];
    expectedRevision: number;
  }
) =>
  request<FieldPolicy>(`/series/${id}/field-locks`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
