import { fileURLToPath } from "node:url";
import preact from "@preact/preset-vite";
import { defineConfig, type Alias } from "vite";

const shim = (name: string) => fileURLToPath(new URL(`./src/shims/${name}.ts`, import.meta.url));

// The tool's code (../src) runs in the browser unchanged: its Node-only imports resolve to
// these shims. Exact matches, so "node:fs" never captures "node:fs/promises".
// Shared with vitest.config.ts, so the tests run the tool under the same aliases as the bundle.
export const browserAliases: Alias[] = [
  { find: /^node:fs$/, replacement: shim("node-fs") },
  { find: /^node:fs\/promises$/, replacement: shim("node-fs-promises") },
  { find: /^node:path$/, replacement: shim("node-path") },
  { find: /^node:crypto$/, replacement: shim("node-crypto") },
];

export default defineConfig({
  plugins: [preact()],
  resolve: { alias: browserAliases },
  // ../src (the tool) and ../schema live outside ui/.
  server: { fs: { allow: [".."] } },
});
