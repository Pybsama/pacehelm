import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    execArgv: ["--no-experimental-webstorage"],
    include: ["tests/shared/**/*.test.ts", "tests/core/**/*.test.ts", "tests/react-ui/**/*.test.ts", "tests/examples/**/*.test.ts"],
  },
});
