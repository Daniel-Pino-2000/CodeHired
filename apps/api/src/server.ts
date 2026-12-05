import { createApp } from './app.js'
import { assertProductionConfig, CONFIG } from './config.js'
import { runMigrations } from './db/migrations.js'
import { seedJobs } from './db/seed.js'
import { JobModel } from './models/job.js'

// Refuses to start without the settings production needs (JWT_SECRET)
assertProductionConfig()

const applied = await runMigrations()
if (applied.length > 0) {
  console.log(`Applied migrations: ${applied.join(', ')}`)
}

// First run on a fresh machine: fill the local database so the UI has something to show.
// Fictional jobs are for development only, never next to real ones in production.
if (CONFIG.IS_DEVELOPMENT && CONFIG.IS_LOCAL_DATABASE && await JobModel.count() === 0) {
  const inserted = await seedJobs()
  console.log(`Database was empty, seeded ${inserted} jobs`)
}

if (!CONFIG.JWT_SECRET) {
  console.warn('JWT_SECRET is not set: sign-in and registration will fail until it is')
}

const app = createApp()

app.listen(CONFIG.PORT, () => {
  console.log(`CodeHired API listening on http://localhost:${CONFIG.PORT}`)
})
