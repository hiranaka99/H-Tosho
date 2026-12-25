import { replaceEqualDeep } from "@tanstack/react-query";

/** `React.memo` comparator: equal objects and arrays rebuilt per render count as unchanged; functions compare by identity. */
export const sameProps = (prev: object, next: object): boolean =>
  replaceEqualDeep(prev, next) === prev;
