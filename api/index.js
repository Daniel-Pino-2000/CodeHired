// Vercel Function: the whole API (https://vercel.com/docs/functions/runtimes/node-js).
// Vercel turns each file in the root `api/` folder into a function; this one re-exports the
// handler compiled by `pnpm --filter @codehired/api build` (vercel.json's buildCommand).
// `vercel.json` rewrites every `/api/*` request here. See docs/deploy.md.
export { default } from '../apps/api/dist/vercel.js'
