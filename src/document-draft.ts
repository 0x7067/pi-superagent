import { copyJson, type JsonValue } from "@earendil-works/chord/json";

/** Detach a strict JSON value while its document transaction is still open. */
export function copyDocumentValue<T extends JsonValue>(value: T): T {
  // copyJson validates the input and preserves its JSON shape.
  return copyJson(value) as T;
}
