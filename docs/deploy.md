# Deploying CodeHired (Vercel + Turso, $0)

CodeHired runs on free plans only:

| Piece | Where | Plan |
| --- | --- | --- |
| Web app (`apps/web`) and API (`apps/api`) | [Vercel](https://vercel.com), one project | Hobby (free) |
| Agent demo (`apps/agent`, Python) | The same Vercel project, as a Python function | Hobby (free) |
| The agent's model | [Groq](https://console.groq.com), `openai/gpt-oss-120b` | Free |
| Database | [Turso](https://turso.tech) (hosted libSQL) | Free |
| Migrations and job ingestion | GitHub Actions | Free for public repositories |
| Error tracking (optional) | [Sentry](https://sentry.io) | Developer (free) |
| Uptime check (optional) | [UptimeRobot](https://uptimerobot.com) | Free |

The agent runs as a demo with a daily budget: see [The agent demo](#the-agent-demo).

You never run a command against the production database yourself: GitHub Actions creates the tables and keeps them up to date (see [Migrations](#migrations)).

## How it fits together

One Vercel project serves both apps from one address (`https://<project>.vercel.app`):

- `/api/...` goes to the API, which runs as a single [Vercel Function](https://vercel.com/docs/functions/runtimes/node-js) (`api/index.js` at the repository root, which re-exports `apps/api/src/vercel.ts`, bundled into `apps/api/dist/function.js`).
- `/agent/...` goes to the agent (`apps/agent`), a [Python function](https://vercel.com/docs/functions/runtimes/python) (`api/agent.py`). See [The agent demo](#the-agent-demo).
- Everything else is the web app, a static Vite build. A path that is not a file (`/jobs/42`, `/profile`) gets `index.html`, and React Router shows the page.

Both live on one origin on purpose: the session cookie is then a first-party cookie, and the browser never makes a cross-origin call, so CORS needs no setup.

If you ever serve the API from another origin, set `VITE_API_URL` to its full address and list the web app's origin in the API's `CORS_ORIGINS`. The API then answers that origin with `Access-Control-Allow-Credentials: true`, so the browser sends the session cookie. The cookie is `SameSite=Lax`, which is enough when both stay on one site (`api.example.com` and `example.com`). On two different sites (`codehired-api.vercel.app` and `codehired.example`) the browser would not send a `Lax` cookie at all: that setup would also need the cookie to be `SameSite=None; Secure` (`apps/api/src/utils/session.ts`).

Why one project rather than two (a web project and an API project joined by a rewrite)? One project means one import, one set of environment variables, one deployment per commit, and preview deployments where the web app and the API always match. Two projects would need a rewrite to the other project's address, which breaks on previews (each preview of the web app would call the production API).

All of this is set in [`vercel.json`](../vercel.json) at the repository root, so the import screen needs almost no changes:

```json
{
  "framework": null,
  "regions": ["iad1"],
  "installCommand": "pnpm install --frozen-lockfile",
  "buildCommand": "pnpm models:fetch && pnpm --filter @codehired/api --filter @codehired/web build",
  "outputDirectory": "apps/web/dist",
  "functions": {
    "api/index.js": {
      "includeFiles": "{apps/api/models/.codehired-models,apps/api/models/all-MiniLM-L6-v2/**,node_modules/.pnpm/onnxruntime-node@*/node_modules/onnxruntime-node/bin/napi-v6/linux/x64/**}"
    },
    "api/agent.py": {
      "maxDuration": 120,
      "excludeFiles": "{.claude/**,.github/**,apps/**,docs/**,e2e/**,packages/**}"
    }
  },
  "headers": [
    {
      "source": "/(.*)",
      "headers": [
        { "key": "X-Content-Type-Options", "value": "nosniff" },
        { "key": "Referrer-Policy", "value": "strict-origin-when-cross-origin" },
        { "key": "Content-Security-Policy", "value": "frame-ancestors 'none'" },
        {
          "key": "Content-Security-Policy-Report-Only",
          "value": "default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' https:; connect-src 'self' https://vercel.com/api/blob/; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
        }
      ]
    }
  ],
  "rewrites": [
    { "source": "/agent/(.*)", "destination": "/api/agent" },
    { "source": "/api/agent/(.*)", "destination": "/api/agent" },
    { "source": "/api", "destination": "/api" },
    { "source": "/api/(.*)", "destination": "/api" },
    { "source": "/(.*)", "destination": "/index.html" }
  ]
}
```

- `framework: null` is the "Other" preset ([vercel.json reference](https://vercel.com/docs/project-configuration/vercel-json)). The repository root is a pnpm workspace, not a Vite app, so no preset fits.
- The build first downloads the embedding model (`pnpm models:fetch`, about 1 second; see [The embedding model](#the-embedding-model)), then compiles the API to `apps/api/dist`, bundles the function into `apps/api/dist/function.js` (`api/index.js` imports it from there; see [Why the function is bundled](#why-the-function-is-bundled)) and builds the web app to `apps/web/dist` (served as static files).
- Rewrites keep the URL the browser asked for ([Rewrites](https://vercel.com/docs/rewrites)). The first match wins, so the agent's rules come before `/api/(.*)`, and the `/api` rules before the catch-all. Static files (`/assets/...`, `/favicon.svg`) are served before the catch-all applies, the same pattern as Vercel's [Vite SPA example](https://vercel.com/docs/frameworks/frontend/vite).
- `headers` adds the security headers to every answer, the API's and the agent's too (see [Security headers](#security-headers)).
- `regions: ["iad1"]` pins the API function to Washington, D.C. (see [Region](#region)).
- The API's routes have no `/api` prefix (`/jobs`, the same as behind Vite's proxy in development); the function removes it before Express sees the request.

### Region

The database and the API function run in the same AWS region, `us-east-1`, so every query stays within one region instead of crossing the country:

- Turso: create the database in **AWS US East (Virginia)**, `us-east-1` (step 1).
- Vercel: the function runs in `iad1`, Washington, D.C., which is AWS `us-east-1` ([Regions](https://vercel.com/docs/regions)). It is Vercel's default for new projects anyway, and `vercel.json` pins it with `"regions": ["iad1"]` so it can't drift ([Configuring regions](https://vercel.com/docs/functions/configuring-functions/region)). Hobby runs functions in a single region, so one is all it can have.

Keep the two together: don't change **Settings > Functions > Function Regions** in Vercel, and if the database ever moves to another region, change `regions` in `vercel.json` to the matching Vercel region in the same change.

### Security headers

A second line of defense (#361): the job page shows sanitized HTML written by other sites, and these headers keep a script from running if one ever got past the sanitizer. `vercel.json` sets them ([headers](https://vercel.com/docs/project-configuration/vercel-json#headers)):

- `X-Content-Type-Options: nosniff`: browsers don't guess a file's type.
- `Referrer-Policy: strict-origin-when-cross-origin`: other sites see this site's address, never the page or its query.
- `Content-Security-Policy`: what a page may load. Anything else is blocked, and the browser's console names it.

**For now** the policy is report-only (`Content-Security-Policy-Report-Only`): browsers report what it would block and block nothing. Only `frame-ancestors`, which browsers ignore in a report-only policy, is enforced already.

| Directive | Allowed | For |
| --- | --- | --- |
| `script-src` | This site | The built files and Vercel Web Analytics (`/_vercel/insights`). No inline scripts and no `eval` |
| `style-src`, `font-src` | This site's styles, Google Fonts | `index.html`'s fonts |
| `img-src` | This site, any `https:` address | Company logos, which can be on any site |
| `connect-src` | This site, `https://vercel.com/api/blob/` | The API, the agent (streamed answers too), and resume uploads, which go straight to Vercel Blob |
| `frame-ancestors` | Nobody | No other site can show this one in a frame |

**To add an outside script, style, font or service,** add its origin to the matching directive in the same change, and never `'unsafe-inline'` or `'unsafe-eval'` for scripts: put an inline script in a file instead. If the API or the agent ever moves to another origin (`VITE_API_URL`, `VITE_AGENT_URL`), it goes in `connect-src`. The end-to-end tests run the built site with these same headers (`vite preview` reads them from `vercel.json`), and `e2e/security-headers.spec.ts` checks the features that depend on them.

`pnpm dev` and the Docker image don't send them. On previews, the Vercel Toolbar (`vercel.live`) is blocked: only the toolbar is affected.

## 1. Create the Turso database

Skip this if you already did it for the ingestion workflow (owner checklist, step 1).

1. Sign up at [app.turso.tech](https://app.turso.tech) (GitHub sign-in works).
2. Create a database named `codehired` in **AWS US East (Virginia), `us-east-1`**. The API function runs in the same place (see [Region](#region)), so each query stays inside one data center.
3. On the database's page, copy its URL: `libsql://codehired-<your-user>.turso.io`.
4. Create an auth token for the database (on the same page; with the CLI: `turso db tokens create codehired`, see [docs.turso.tech](https://docs.turso.tech)). Copy it: it is shown once.
5. Save both as GitHub repository secrets, from the repository folder (each command asks for the value, so it never lands in your shell history):

   ```powershell
   gh secret set DATABASE_URL
   gh secret set DATABASE_AUTH_TOKEN
   ```

   Or in the browser: **Settings > Secrets and variables > Actions > New repository secret**.

Then start the [Migrate database](../.github/workflows/migrate.yml) workflow once (**Actions > Migrate database > Run workflow**, or `gh workflow run migrate.yml`). Its summary lists the migrations it applied. You can skip this: the next scheduled ingestion migrates first anyway.

Keep the URL and the token at hand: Vercel needs them too (step 3).

## 2. Import the repository on Vercel

1. Sign up at [vercel.com/signup](https://vercel.com/signup) and choose **Continue with GitHub**. Pick the **Hobby** plan. Hobby is free and meant for personal projects; read [Vercel's terms](https://vercel.com/legal/terms) before using it for anything commercial.
2. Open [vercel.com/new](https://vercel.com/new). Under **Import Git Repository**, connect your GitHub account if asked, and let the Vercel GitHub app see the `CodeHired` repository (all repositories, or only this one).
3. Click **Import** next to `CodeHired`. The **Configure Project** screen opens. Its fields:

   | Field | What to enter |
   | --- | --- |
   | **Vercel Team** | Your personal account (Hobby) |
   | **Project Name** | `codehired`. It becomes the address, `https://codehired.vercel.app`, if that name is free; otherwise Vercel adds a suffix. It can be changed later |
   | **Framework Preset** | `Other`. `vercel.json` sets this anyway; if the screen picked something else (Vite), change it to `Other` |
   | **Root Directory** | Leave it as `./` (the repository root). Do **not** pick `apps/web` or `apps/api`: the build needs the whole workspace, and the API function lives in `api/` at the root |
   | **Build and Output Settings** | Leave every override switch **off**. `vercel.json` sets the commands: Build `pnpm --filter @codehired/api --filter @codehired/web build`, Output Directory `apps/web/dist`, Install `pnpm install --frozen-lockfile` |
   | **Environment Variables** | Add the variables in step 3 now, before the first deploy |

4. Click **Deploy**. The first deployment of a project is a production deployment ([Environments](https://vercel.com/docs/deployments/environments)). It takes a few minutes; when it is done, Vercel shows the address.

Monorepo notes ([Monorepos](https://vercel.com/docs/monorepos)): Vercel installs with pnpm because the repository has a `pnpm-lock.yaml` ([Node.js runtime](https://vercel.com/docs/functions/runtimes/node-js)), and uses the Node.js major version from `engines.node` in the root `package.json` (`>=22`, so the newest Vercel offers; [Node.js versions](https://vercel.com/docs/functions/runtimes/node-js/node-js-versions)).

## 3. Environment variables

Add them on the import screen, or later in the project: **Settings > Environment Variables**. For each one, tick the environments it applies to. A change only reaches new deployments: after changing one, redeploy (**Deployments**, the **...** menu on the latest one, **Redeploy**) ([Environment variables](https://vercel.com/docs/environment-variables)).

| Name | Required | Environments | Value |
| --- | --- | --- | --- |
| `DATABASE_URL` | Yes | Production, Preview | The Turso URL from step 1: `libsql://codehired-<your-user>.turso.io` |
| `DATABASE_AUTH_TOKEN` | Yes | Production, Preview | The Turso token from step 1 |
| `JWT_SECRET` | Yes | Production, Preview | 32 random bytes, generated as below. The API refuses to answer without it (or with fewer than 32 characters) |
| `SENTRY_DSN` | No | Production (and Preview if you want preview errors too) | Your Sentry project's DSN (step 5). Without it no error is sent anywhere |
| `AGENT_API_KEY` | No | Production | A Google AI Studio key for the AI job summaries (Gemini Flash, free tier). Without it the job page says summaries are not set up. `AGENT_BASE_URL`, `AGENT_MODEL` and `AI_SUMMARY_DAILY_LIMIT` are optional: see "AI summaries" in the README. The agent never reads these three |
| `GROQ_API_KEY` | No | Production | A Groq key for the agent demo (the fit check and the assistant). Without it both say the agent isn't set up. See [The agent demo](#the-agent-demo) |
| `AGENT_DAILY_TOKEN_BUDGET`, `AGENT_CHATS_PER_USER_PER_DAY` | No | Production | The agent demo's limits; leave them unset for the defaults, 160000 and 5 |
| `AI_FEATURES`, `AI_FEATURES_ALLOWLIST`, `AI_FEATURES_BACK_BY` | No | Production | The pause switch (#220): `AI_FEATURES=paused` pauses the AI features for everyone but the allowlisted user ids. Unset: on. It pauses the site only: also set the GitHub repository variable `AI_FEATURES` = `paused` (Settings, Secrets and variables, Actions, Variables) so the daily digest in the Ingest workflow makes no model call either (#268). See [Pausing the AI features](agent.md#pausing-the-ai-features-220) |
| `ADMIN_USER_IDS` | No | Production | User ids, comma-separated, who may see the admin page `/admin/ai` (#232); anyone else gets 404. Unset: nobody. See [Monitoring the model calls](agent.md#monitoring-the-model-calls-in-production-232) |
| `AI_MODEL_REQUESTS_PER_DAY` | No | Production | The reference line on the admin page's requests chart and its "last 24 hours" tile: the model's requests in any 24 hours (default 100, Groq's free plan for gpt-oss-120b, #261). The tokens chart's line is the site's own `AGENT_DAILY_TOKEN_BUDGET` |
| `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN`, `ALERTS_FROM`, `SITE_URL` | No, but needed for email verification | Production | The same values as the GitHub secrets of the job alerts (README, "Job alerts with Gmail": CodeHired's own Gmail account, never another app's). The API emails each new account a verification link through them. Without them it can't, and new accounts get 14 days to verify instead. `RESEND_API_KEY` works in place of the three `GMAIL_*` |
| `BLOB_STORE_ID` | No | Production, Preview | Not typed in: Vercel adds it when you connect the resume store (see [Resume uploads](#resume-uploads-vercel-blob)). Without it the profile says uploads aren't set up and the resume link still works |

Generate `JWT_SECRET` in PowerShell (it prints the value once; paste it straight into Vercel and don't save it anywhere else):

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Mark `DATABASE_AUTH_TOKEN`, `JWT_SECRET`, `SENTRY_DSN`, `AGENT_API_KEY`, `GROQ_API_KEY`, `GMAIL_CLIENT_SECRET` and `GMAIL_REFRESH_TOKEN` as secret if the form offers it (secret values are write-only after saving). Changing `JWT_SECRET` later signs everyone out; nothing else breaks.

Do **not** set these; the defaults are right on Vercel:

| Name | Why not |
| --- | --- |
| `NODE_ENV` | Vercel sets `VERCEL=1`, and the API treats every Vercel deployment as production (secure cookies, `JWT_SECRET` required, no demo jobs). Setting `NODE_ENV=production` in the project would also apply to the build, where it makes pnpm skip the dev dependencies the build needs (TypeScript, Vite) |
| `CORS_ORIGINS` | The web app and the API share one origin, so the browser makes no CORS requests |
| `TRUST_PROXY` | Defaults to `1` outside development: Vercel's proxy is the one hop in front of the API, so the login rate limit counts the visitor's IP |
| `PORT` | A function doesn't listen on a port |

Previews and production share the one Turso database (a second database would need its own migrations and ingestion). So a preview deployment shows real jobs and real accounts. A pull request that adds a migration can fail on its preview until it merges and the migration runs; that's expected.

### The site's address in the web app

Link previews (Open Graph and Twitter cards), `robots.txt` and `sitemap.xml` name the site as `https://codehired.vercel.app`: in [`apps/web/index.html`](../apps/web/index.html), [`apps/web/public/robots.txt`](../apps/web/public/robots.txt) and [`apps/web/public/sitemap.xml`](../apps/web/public/sitemap.xml). If Vercel gave the project another address, or you add a domain, change it in those three files. Check a preview at [opengraph.xyz](https://www.opengraph.xyz/) after deploying.

## 4. Check the deployment

Open, with your address:

- `https://<project>.vercel.app/api/health`: `{"status":"ok"}`
- `https://<project>.vercel.app/agent/health`: `{"status":"ok","model_configured":true}` (`false` until `GROQ_API_KEY` is set). It calls no model
- `https://<project>.vercel.app/`: the home page with jobs (after the first ingestion has run)
- `https://<project>.vercel.app/jobs`: reload the page; it must still load (the SPA fallback)
- Register an account, sign out, sign in: the session cookie works

If `/api/health` answers `500`, open the project's **Logs** tab. `JWT_SECRET is not set` or `JWT_SECRET is too short` means step 3 is incomplete; add it and redeploy. `no such table` means the database is not migrated yet: run the Migrate database workflow.

## Preview and production deployments

([Environments](https://vercel.com/docs/deployments/environments))

- **Production:** every push to `main` (each merged pull request) deploys to the production address.
- **Preview:** every push to another branch, and every pull request, gets its own address; Vercel's bot comments it on the pull request. Previews use the variables ticked for **Preview**. New projects protect previews with Vercel Authentication by default (only you, signed in to Vercel, can open them; **Settings > Deployment Protection**); production is public.
- **Rollback:** on **Deployments**, an earlier production deployment's **...** menu can put it back (Instant Rollback) in seconds.
- Changes to `apps/agent` or the docs alone still redeploy; that's harmless.

## Migrations

Two GitHub Actions workflows apply `apps/api/src/db/migrations/*.sql` to Turso with `pnpm db:migrate`, which skips the migrations already applied:

- [Migrate database](../.github/workflows/migrate.yml): on every push to `main` that changes a migration, and on demand (**Actions > Migrate database > Run workflow**).
- [Ingest jobs](../.github/workflows/ingest.yml): every scheduled or manual run migrates before it ingests (except a dry run), so a new database gets its tables on the first run.

Both skip cleanly, with a notice and a green run, while the `DATABASE_URL` and `DATABASE_AUTH_TOKEN` repository secrets are missing, and they never run at the same time (one concurrency group). The API function never migrates.

A migration should keep the previous code working (add columns and tables; don't rename or drop in the same change), because Vercel may deploy the new code a minute before the migration runs, or the other way around.

## 5. Error tracking with Sentry (optional)

The API reports every error that answers `500` to Sentry when `SENTRY_DSN` is set, and does nothing without it ([`apps/api/src/sentry.ts`](../apps/api/src/sentry.ts)). It sends the error and its stack trace only: no request bodies, cookies, headers or query strings. Client mistakes (`400`, `404`, `429`) are never reported.

1. Sign up at [sentry.io/signup](https://sentry.io/signup/) (Developer plan: free, 5,000 errors a month).
2. Create a project with the platform **Node.js** (or **Express**). Skip the SDK setup steps: the code is already in place.
3. Copy the project's **DSN** (**Project Settings > Client Keys (DSN)**; it looks like `https://<key>@o<number>.ingest.<region>.sentry.io/<number>`).
4. Add it in Vercel as `SENTRY_DSN` (step 3), for Production, and redeploy.

Events are tagged with the environment (`production` or `preview`, from Vercel's `VERCEL_ENV`). The web app has no Sentry yet.

## 6. Uptime check with UptimeRobot (optional)

1. Sign up at [dashboard.uptimerobot.com/sign-up](https://dashboard.uptimerobot.com/sign-up/) (free: 50 monitors, checked every 5 minutes).
2. **New monitor**: type **HTTP(s)**, URL `https://<project>.vercel.app/api/health`, interval 5 minutes, and your email as the alert contact.

`/api/health` answers `200 {"status":"ok"}` when the API function starts, so the check catches a broken deployment or a missing `JWT_SECRET`. It doesn't query the database. Each check is one function call: about 8,600 a month, far below Hobby's 1,000,000 included invocations ([Hobby plan](https://vercel.com/docs/plans/hobby)).

## Limits worth knowing (Hobby)

From [Hobby plan](https://vercel.com/docs/plans/hobby) and [Function duration](https://vercel.com/docs/functions/configuring-functions/duration):

- 1,000,000 function invocations, 4 hours of active CPU and 360 GB-hours of memory a month.
- A function call can run up to 300 seconds (the default too); API calls take milliseconds.
- 100 deployments a day.
- A Python function may be 500 MB uncompressed ([Limitations](https://vercel.com/docs/functions/limitations)); the agent's dependencies are a small part of that. `vercel.json` gives it 120 seconds (a chat is a few model calls, plus one wait of up to 20 seconds when Groq asks for it).
- Login rate limits are counted in memory per function instance, so with several instances running at once the limit is per instance. That's fine at this scale.

### Why the function is bundled

Vercel's Node.js runtime loads functions with `require(esm)` turned off, as if Node were started with `--no-experimental-require-module`, whatever the project's Node.js version. Node 22.12+ and 24 allow it by default, so locally and in the tests a CommonJS package may `require()` an ES-module-only package; on Vercel the same code crashes the function at startup (`ERR_REQUIRE_ESM`, every `/api` request answers 500 `FUNCTION_INVOCATION_FAILED`). The first deploy did exactly that: `sanitize-html` (CommonJS) requires `htmlparser2`, ES modules only since version 11.

So the build bundles the function with esbuild (`apps/api/scripts/bundle-function.mjs`): CommonJS and ES modules are linked together at build time, and nothing `require()`s an ES module at run time. Three packages stay outside the bundle and load from `node_modules`: `@node-rs/argon2` and `@libsql/client` (native binaries) and `@sentry/node` (it instruments modules as they load); the function imports all three as ES modules.

CI checks it after the build: `pnpm --filter @codehired/api check:function` loads `api/index.js` with `require(esm)` off and asks it for `/api/health` and `/api/health/embeddings`. Run it after adding a dependency to the API.

### The embedding model

Resume matching and search by meaning (#233) turn text into vectors with a small sentence model, [`all-MiniLM-L6-v2`](https://huggingface.co/Xenova/all-MiniLM-L6-v2) quantized to 8 bits (ONNX, 384 dimensions), that the API function runs itself with [`onnxruntime-node`](https://www.npmjs.com/package/onnxruntime-node) on the CPU. No outside API and no key: Groq has no embeddings, and the free plans that do would be one more account.

- **The files** come from the Hugging Face revision pinned in [`apps/api/src/embeddings/models.ts`](../apps/api/src/embeddings/models.ts), and every file's SHA-256 is checked; a changed file is refused. `pnpm models:fetch` writes them to `apps/api/models` (gitignored). The build runs it, and `includeFiles` in `vercel.json` adds them to the function, with ONNX Runtime's Linux x64 library (`onnxruntime-node` is outside the bundle, like the other native packages).
- **Size.** The function is about 88 MB unzipped: ONNX Runtime's Linux library 47 MB, the model 24 MB, the rest of the API 17 MB. Vercel's limit is 250 MB. The npm package holds the library for every system (288 MB); only the Linux one is included.
- **Cold start.** Measured on a preview deployment (2026-12-18) through `GET /api/health/embeddings`: the first request of a new instance loads the model in 194 ms and embeds a query in 10 ms; on a warm instance a query takes 3 ms. Locally (one thread) a 256-token posting takes about 31 ms. Search responses say where the time went in a `Server-Timing` header (`model`, `embed`, `db`).
- **Jobs are embedded on GitHub's runners**, not on Vercel: the [`Ingest jobs`](../.github/workflows/ingest.yml) workflow runs `pnpm embed` after every ingestion, for the listed jobs that have no vector or whose text changed. The function only embeds what a request brings: a search's text, and a resume once, when it is uploaded or first matched (it is stored, like the job vectors, in Turso).
- **Without the files** (a build that couldn't download them, Docker, `pnpm dev` before `pnpm models:fetch`) the API still starts: search by meaning answers `503`, and "Recommended for you" falls back to the fit score.

## The agent demo

The agent (`apps/agent`, FastAPI) runs as a [Python function](https://vercel.com/docs/functions/runtimes/python) in this same project (#127), so it shares the web app's address: the session cookie reaches it and the browser makes no cross-origin call. On the site it powers **Am I a good fit?** on each job page and the **Job search assistant** (`/assistant`, in the account menu), both for signed-in users only.

**How Vercel builds it.** Each `.py` file in the root `api/` folder becomes a function that serves its ASGI `app`. `api/agent.py` imports it from `codehired_agent.hosted`. Vercel looks for the dependencies from the function's folder up to the repository root, so [`api/pyproject.toml`](../api/pyproject.toml) and `api/uv.lock`, next to the function, install the agent package from `apps/agent` with the versions locked there; `api/.python-version` picks Python 3.12. After changing the agent's dependencies, run `uv lock` in `api/` too: CI fails while `api/uv.lock` is out of date or locks different versions than `apps/agent/uv.lock`. Python functions include every file of the repository by default, so `excludeFiles` in `vercel.json` leaves out the rest of the monorepo (the agent is installed as a package, not read from `apps/`).

**The model.** Groq's `openai/gpt-oss-120b` on the free plan: **100 requests a day**, counted over a rolling 24 hours (not reset at midnight), and 8,000 tokens a minute. The limits are per Groq account, so the live site and the evaluations share them. Measured on 2026-12-16 from the `x-ratelimit-*` headers of a call ([Groq: limits and compatibility](agent.md#groq-limits-and-compatibility-read-2026-12-07)); on 2026-12-08 the same headers said 1,000 requests a day. No daily token cap shows in the headers, but the evaluation's 429s on 2026-12-19 named one, `TPD: Limit 200000`: 200,000 tokens over the same rolling 24 hours. Groq doesn't announce free-plan changes, so read the headers again before sizing anything on them. The key goes in `GROQ_API_KEY`, not `AGENT_API_KEY`: every function of the project sees the same variables, and the API reads `AGENT_API_KEY` as the Gemini key of its job summaries, so a shared name would send each key to the other's endpoint. The key stays in the function's environment; the web app never sees it. Without it, `/agent/health` says `"model_configured": false` and both features answer that the agent isn't set up.

**The limits** (`apps/agent/codehired_agent/usage.py`), counted per UTC day:

| Limit | Default | Variable | When it runs out |
| --- | --- | --- | --- |
| Model tokens for everyone, chats and fit checks together (a fit check spends tokens only the first time anyone checks a posting, #151) | 160,000 (about 30 to 60 model calls of Groq's 100 a day, see below) | `AGENT_DAILY_TOKEN_BUDGET` | `429`: "The demo has used today's free model budget; it resets at 00:00 UTC", with a link to the README's recorded conversations |
| Chat messages per account | 5 | `AGENT_CHATS_PER_USER_PER_DAY` | `429` naming the cap |
| Requests per visitor address | 10 a minute | `AGENT_RATE_LIMIT_PER_MINUTE` | `429` with `Retry-After` |

A request starts only while 10,000 tokens (about one chat) are left, and runs with what is left as its own budget, which the loop checks before each model call. Requests running at the same moment can each take what is left, so a day can end a few thousand tokens over.

**Sized against 100 requests a day.** Groq counts requests, the site counts tokens. Most model calls carry 2,700 to 6,000 tokens (a chat call's system prompt and tool schemas alone are about 2,700; a fit check is 4,000 to 6,000), so 160,000 tokens is about 30 to 60 calls: about 16 chat messages at three calls each. The daily digest's reads (`digest-read`) count in the same budget. That keeps the site under Groq's 100 and leaves the rest for the evaluations. Two things can still reach Groq's limit before the budget: an evaluation run on the same key (about three calls a task; pause the AI features while one runs, [#220](agent.md#pausing-the-ai-features-220), in both places: Vercel's `AI_FEATURES` and the GitHub repository variable `AI_FEATURES`, #268), and two busy days back to back, since Groq's window rolls while the budget resets at 00:00 UTC. Then the agent answers that the model's limit for the last 24 hours is used up and frees up gradually, with a wait of about an hour (about three requests for a chat; longer when Groq's `retry-after` says so, #261), never with an error.

When Groq itself answers `429` (its per-minute limit), the agent waits once if Groq asks for 20 seconds or less, then answers with a clear message instead of an error.

**State.** A serverless function keeps nothing between requests, and each request may reach another instance. So what must outlive a request lives in the Turso database, in the tables the migrations `016_agent.sql`, `019_job_requirements.sql` and `020_agent_user_data.sql` create: the day's token count, each account's message count, the saves waiting for the user's confirmation, and each posting's requirements as the fit check read them (30 days, shared by every user, #151; `agent_fit_checks`, the per-user cache before it, is no longer used and was emptied by 020). The agent reaches them over Turso's HTTP API with the same `DATABASE_URL` and `DATABASE_AUTH_TOKEN` as the API. The per-address rate limit stays in memory per instance, like the API's login limit.

**Logs.** Each request logs one line with its tokens and the day's total so far (**Logs** tab, filter on `agent`).

**Previews.** The key is set for Production only, so previews say the agent isn't set up. A preview's agent would call its own deployment's `/api`, which Vercel Authentication protects; to try the agent on a preview, set `CODEHIRED_API_URL` to the production API for Preview, or turn the protection off.

## Resume uploads (Vercel Blob)

Candidates can upload a PDF or Word (.docx) resume on their profile, up to 5 MB, one each (#114). The files live in a **private** [Vercel Blob](https://vercel.com/docs/vercel-blob/private-storage) store: nothing in it has a public URL.

**Connect it** (once, in the Vercel dashboard; no card needed on Hobby):

1. Open the `codehired` project, then the **Storage** tab, and select **Create Storage** (or **Create Database**), then **Blob**, then **Continue**.
2. Name it `codehired-resumes`, set **Access** to **Private** (it can't be changed later), pick the region **Washington, D.C., USA (iad1)** (the functions run there) and create it.
3. When it asks which environments to connect, tick **Production** and **Preview** (previews share the production database, so they should see the same files). Leave **Add a read-write token env var** unticked: on Vercel the API signs in with the deployment's OIDC token and the `BLOB_STORE_ID` the connection adds.
4. Redeploy production (**Deployments**, the **...** menu on the latest one, **Redeploy**). The profile page's **Resume file** section then shows **Upload your resume**.

**How it works.** A 5 MB file is more than a Vercel Function accepts in a request body (4.5 MB), so the browser sends the file straight to the store: the API hands out a presigned upload URL for one pathname, `resumes/<user id>/<random>.pdf`, valid for 5 minutes, limited to PDF and DOCX and to 5 MB. Then the API reads the file back, checks its type by its first bytes (`%PDF-`, or a ZIP holding `word/document.xml`), extracts its text (up to 30 pages and 50,000 characters) and saves it in the `resumes` table (migration `017_resumes.sql`) with the file name, size and date. A file that fails a check is deleted. Downloads go through the API (`GET /api/me/resume/file`): only the owner gets it, as an attachment, with `Cache-Control: private, no-store`. Replacing the file deletes the old one; removing it deletes every file under the user's folder.

**Text.** The agent's fit check and `score_fit` use the stored text (`GET /api/me/resume/text`) when the profile has no skills, and the profile offers the technologies it mentions as skills. No file contents or text are logged.

**Limits** (Hobby, a month, shared by the project): 1 GB stored, 10,000 simple and 2,000 advanced operations. An upload costs one advanced operation (removing a resume another one, for listing its folder); reading files is simple operations. Past a limit, Vercel stops Blob for the rest of the 30 days rather than charging. The API allows 20 uploads, confirmations and removals per visitor address every 15 minutes.

Locally (and in Docker) there is no store, so uploads are off; set `BLOB_READ_WRITE_TOKEN` to a store's read-write token in `apps/api/.env` to try them against a real store.

## Running the production build locally

Without a Vercel account you can still check the function the way Vercel runs it:

```powershell
pnpm --filter @codehired/api --filter @codehired/web build
pnpm db:migrate
```

`pnpm --filter @codehired/api check:function` loads the function the way Vercel does (see [Why the function is bundled](#why-the-function-is-bundled)). To try it against your database, serve `api/index.js` with Node's `http` module, with `VERCEL=1` and a `JWT_SECRET` set: `/api/health` answers `{"status":"ok"}`, and without `JWT_SECRET` the import fails with `JWT_SECRET is not set`. The tests in `apps/api/test/vercel.test.ts` check the same handler through Supertest.
