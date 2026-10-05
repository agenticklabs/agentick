import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["**/__tests__/**/*.spec.ts", "__conformance__/**/*.spec.ts"],
    exclude: ["node_modules/**"],
  },
});
