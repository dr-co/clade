import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { echo } from "./handlers/echo.js";

const here = dirname(fileURLToPath(import.meta.url));
const spec = parse(readFileSync(join(here, "../openapi.yaml"), "utf8"));

export const plugin = {
  name: "tickets",
  spec,
  mount: "/tickets",
  configSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      greetingPrefix: { type: "string", default: "Привет" },
      punctuation: { type: "string", default: "!" },
    },
  },
  config: {},
  needs: [],
  handlers: { echo },
};
