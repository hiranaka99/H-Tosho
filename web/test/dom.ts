// Import first in a component test (`import "./dom.ts";`), before React or
// Testing Library, so both see a DOM. node:test has no global afterEach for
// Testing Library to hook, so this registers its cleanup itself.
import { afterEach } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const { cleanup } = await import("@testing-library/react");
afterEach(cleanup);
