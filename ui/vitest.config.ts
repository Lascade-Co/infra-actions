import { defineConfig } from "vitest/config";
import { browserAliases } from "./vite.config.ts";

// Tests import the tool from ../src under the same aliases as the browser bundle. To reach real
// Node modules, a test imports them without the "node:" prefix ("fs", "crypto"), which is not aliased.
export default defineConfig({
  resolve: { alias: browserAliases },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
});
