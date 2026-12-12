import express, { Router } from 'express'
import { DigestController } from '../controllers/digest.js'

// Public: turning the digest email off needs no sign-in, only the token in its link (#134)
export const digestRouter = Router()

// One-click unsubscribe (RFC 8058) posts `List-Unsubscribe=One-Click` as a form
digestRouter.post('/unsubscribe', express.urlencoded({ extended: false }), DigestController.unsubscribe)
