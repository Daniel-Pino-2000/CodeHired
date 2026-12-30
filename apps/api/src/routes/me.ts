import { Router } from 'express'
import { ApplicationController } from '../controllers/application.js'
import { DigestController } from '../controllers/digest.js'
import { PastedPostingController } from '../controllers/pasted-posting.js'
import { ProfileController } from '../controllers/profile.js'
import { RecommendationController } from '../controllers/recommendation.js'
import { SavedJobController } from '../controllers/saved-job.js'
import { SavedSearchController } from '../controllers/saved-search.js'
import { requireAuth } from '../middlewares/auth.js'

// The signed-in user's own data. Every route added here (favorites #13, applications #14,
// profile #15) is behind requireAuth, so it answers 401 without a valid session.
export const meRouter = Router()

meRouter.use(requireAuth)

meRouter.get('/saved-jobs', SavedJobController.getAll)
meRouter.put('/saved-jobs/:jobId', SavedJobController.save)
meRouter.delete('/saved-jobs/:jobId', SavedJobController.remove)

// The full posting the user pasted for a job with only a preview (#359)
meRouter.get('/postings/:jobId', PastedPostingController.get)
meRouter.put('/postings/:jobId', PastedPostingController.put)
meRouter.delete('/postings/:jobId', PastedPostingController.remove)

meRouter.get('/applications', ApplicationController.getAll)
meRouter.post('/applications', ApplicationController.create)
meRouter.patch('/applications/:id', ApplicationController.update)
meRouter.delete('/applications/:id', ApplicationController.remove)

meRouter.get('/profile', ProfileController.get)
meRouter.put('/profile', ProfileController.save)

// Listed jobs ranked by fit against the profile (#133)
meRouter.get('/recommendations', RecommendationController.getAll)

// The daily digest (#134): today's new jobs worth applying to, and the email's settings
meRouter.get('/today', DigestController.today)
meRouter.get('/digest', DigestController.getSettings)
meRouter.put('/digest', DigestController.saveSettings)
meRouter.delete('/digest/saves/:id', DigestController.dismissSave)

// Job alerts: saved searches emailed as a digest (#22)
meRouter.get('/saved-searches', SavedSearchController.getAll)
meRouter.post('/saved-searches', SavedSearchController.create)
meRouter.delete('/saved-searches/:id', SavedSearchController.remove)
