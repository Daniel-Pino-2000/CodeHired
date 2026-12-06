// Vercel Function: the whole API (https://vercel.com/docs/functions/runtimes/node-js).
// Vercel turns each file in the root `api/` folder into a function; this one re-exports the
// handler bundled by `pnpm --filter @codehired/api build` (vercel.json's buildCommand), from
// `apps/api/src/vercel.ts`. Why a bundle: apps/api/scripts/bundle-function.mjs.
// `vercel.json` rewrites every `/api/*` request here. See docs/deploy.md.
export { default } from '../apps/api/dist/function.js'
