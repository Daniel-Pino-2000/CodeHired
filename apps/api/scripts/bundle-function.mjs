// Bundles the Vercel Function (`src/vercel.ts`) into one ES module, `dist/function.js`, which
// `api/index.js` at the repository root re-exports. See docs/deploy.md.
//
// Why a bundle: Vercel's Node.js runtime loads functions with `require(esm)` turned off (as if
// started with `--no-experimental-require-module`), so a CommonJS package that `require()`s an
// ESM-only package crashes the function at startup with ERR_REQUIRE_ESM. sanitize-html (CommonJS)
// requires htmlparser2 (ESM-only since v11) and did exactly that. In the bundle, esbuild links
// CommonJS and ESM code together at build time, so nothing calls `require()` on an ES module at
// run time. `pnpm --filter @codehired/api check:function` loads the result the way Vercel does.
import { build } from 'esbuild'

await build({
  entryPoints: ['src/vercel.ts'],
  outfile: 'dist/function.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  logLevel: 'warning',
  // Left in node_modules and loaded at run time (Vercel copies what the bundle imports):
  // - @node-rs/argon2 and @libsql/client load native binaries (`.node` files)
  // - @sentry/node instruments modules as they load, which only works on unbundled packages
  // - onnxruntime-node (the embeddings, #233) loads a native binary and its shared library;
  //   vercel.json's includeFiles adds the Linux x64 library, which tracing can't see
  // The first three import as ES modules (see the check above); onnxruntime-node is CommonJS,
  // imported with import(), which needs no require(esm).
  external: ['@node-rs/argon2', '@libsql/client', '@sentry/node', 'onnxruntime-node'],
  // Bundled CommonJS code calls `require()` for Node's built-ins (express does), and an ES module
  // has no `require`: give it one
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
})
