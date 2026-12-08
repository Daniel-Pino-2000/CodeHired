import express, { Router } from 'express'
import { SavedSearchController } from '../controllers/saved-search.js'

// Public: unsubscribing from an alert email needs no sign-in, only the token in its link (#22)
export const alertsRouter = Router()

// One-click unsubscribe (RFC 8058) posts `List-Unsubscribe=One-Click` as a form
alertsRouter.post('/unsubscribe', express.urlencoded({ extended: false }), SavedSearchController.unsubscribe)
