import { defineConfig } from "vitest/config";

export default defineConfig({
  // Runtime suites launch local workerd directly. Do not infer development secrets.
  envDir: false,
  test: { environment: "node", include: ["test/**/*.test.ts"], testTimeout: 15_000 },
});
