import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    cli: "src/cli.ts",
  },
  format: ["esm"],
  dts: {
    entry: {
      index: "src/index.ts",
    },
  },
  platform: "node",
  target: "node22",
  sourcemap: true,
  clean: true,
});
