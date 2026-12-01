import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  root: fileURLToPath(new URL("./web/", import.meta.url)),
  appType: "mpa",
  build: {
    outDir: "../dist",
    emptyOutDir: true,
  },
});
