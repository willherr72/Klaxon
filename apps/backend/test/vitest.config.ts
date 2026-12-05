import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";

// Convex bundles `.wasm` imports as compiled WebAssembly modules. Tests that
// load the Convex Auth password component (argon2id) need the same shape.
const wasmModules = {
  name: "convex-wasm-module",
  enforce: "pre" as const,
  load(id: string) {
    if (!id.endsWith(".wasm")) return;
    const bytes = readFileSync(id).toString("base64");
    return `const bytes = Uint8Array.from(atob(${JSON.stringify(bytes)}), c => c.charCodeAt(0));\n` +
      "export default new WebAssembly.Module(bytes);";
  },
};

export default defineConfig({
  plugins: [wasmModules],
  test: {
    environment: "edge-runtime",
    include: ["test/**/*.test.ts"],
    maxWorkers: 2,
    testTimeout: 30_000,
    server: { deps: { inline: [/password-hash-wasm/, /@convex-dev[\\/]auth/, /@convex-dev[\\/]rate-limiter/] } },
  },
});
