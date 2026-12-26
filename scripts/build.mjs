import * as esbuild from "esbuild";

const watch = process.argv.includes("--watch");

/** @type {esbuild.BuildOptions} */
const sharedOptions = {
  bundle: true,
  sourcemap: true,
  target: "es2022",
  define: {
    "process.env.NODE_ENV": '"production"',
  },
  loader: {
    ".css": "text",
  },
};

/** @type {esbuild.BuildOptions[]} */
const configs = [
  {
    ...sharedOptions,
    entryPoints: ["src/content.ts", "src/live-bridge.ts"],
    format: "iife",
    outdir: "dist",
  },
  {
    ...sharedOptions,
    entryPoints: [
      "src/popup.ts",
      "src/options.ts",
      "src/worker-host.ts",
      "src/log-worker.ts",
    ],
    format: "esm",
    outdir: "dist",
    external: ["./wasm/*"],
  },
];

if (watch) {
  const contexts = await Promise.all(configs.map((config) => esbuild.context(config)));
  await Promise.all(contexts.map((context) => context.watch()));
  console.log("[GHA++] Watching TypeScript/TSX entrypoints…");
} else {
  await Promise.all(configs.map((config) => esbuild.build(config)));
}
