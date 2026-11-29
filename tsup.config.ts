import { defineConfig } from "tsup"

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "cli/index": "src/cli/index.ts",
    "adapters/opencode/index": "adapters/opencode/index.ts",
  },
  format: ["esm"],
  target: "node20",
  platform: "node",
  dts: true,
  sourcemap: true,
  clean: true,
  // native addon + optional deps stay external
  external: ["better-sqlite3"],
  noExternal: [],
})
