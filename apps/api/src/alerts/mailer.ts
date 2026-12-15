// Sends the job alert emails (#22). Through the Gmail API from a Gmail account made for CodeHired
// (#144), or through Resend's HTTP API; tests pass a fake that keeps the messages instead.
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export interface EmailMessage {
  to: string
  subject: string
  html: string
  text: string
  headers?: Record<string, string>
}

export interface Mailer {
  send (message: EmailMessage): Promise<void>
}

export interface ResendOptions {
  apiKey: string
  // `CodeHired <alerts@your-domain>`: the domain must be verified on Resend
  from: string
  fetch?: typeof fetch
}

const RESEND_URL = 'https://api.resend.com/emails'
const TIMEOUT_MS = 15_000

export function createResendMailer ({ apiKey, from, fetch: fetchImpl = fetch }: ResendOptions): Mailer {
  return {
    async send ({ to, subject, html, text, headers }) {
      const response = await fetchImpl(RESEND_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to: [to], subject, html, text, headers }),
        signal: AbortSignal.timeout(TIMEOUT_MS)
      })
      if (!response.ok) {
        // Resend answers `{ name, message }`; never echo the key or the address
        const body = await response.json().catch(() => null) as { message?: string } | null
        throw new Error(`Resend answered ${response.status}${body?.message ? `: ${body.message}` : ''}`)
      }
    }
  }
}

export interface GmailOptions {
  clientId: string
  clientSecret: string
  // From authorizing the Gmail account once with the `gmail.send` scope (README, "Job alerts with Gmail")
  refreshToken: string
  // The Gmail account itself with a name, `CodeHired <name@gmail.com>`: Gmail sends from the
  // authorized account whatever this says
  from: string
  fetch?: typeof fetch
  now?: () => number
  // Changed by tests only
  boundary?: () => string
}

export const GMAIL_TOKEN_URL = 'https://oauth2.googleapis.com/token'
export const GMAIL_SEND_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send'

// The refresh token was revoked (the Gmail password changed, access was removed) or went unused
// for six months: no email can go out until the secret is replaced
export class GmailInvalidGrantError extends Error {
  // No other alert of the run can be sent either: the digest stops instead of failing each one
  readonly fatal = true
  constructor () {
    super('Gmail refused the refresh token (invalid_grant): it was revoked or went unused for six months. ' +
      'Get a new one (README, "Job alerts with Gmail", step 6) and update the GMAIL_REFRESH_TOKEN secret')
    this.name = 'GmailInvalidGrantError'
  }
}

// Two HTTPS calls, both with `fetch`: the refresh token buys a short-lived access token (kept
// until a minute before it runs out), then `users.messages.send` takes the whole MIME message.
export function createGmailMailer ({
  clientId, clientSecret, refreshToken, from, fetch: fetchImpl = fetch, now = Date.now, boundary
}: GmailOptions): Mailer {
  let kept: { value: string, expiresAt: number } | undefined
  let grantRevoked = false

  async function accessToken (forceRefresh = false) {
    // Google already said no: don't ask again for every later alert
    if (grantRevoked) throw new GmailInvalidGrantError()
    if (!forceRefresh && kept && now() < kept.expiresAt) return kept.value

    const response = await fetchImpl(GMAIL_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token'
      }).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    })
    const body = await response.json().catch(() => null) as
      { access_token?: string, expires_in?: number, error?: string } | null
    if (!response.ok || !body?.access_token) {
      if (body?.error === 'invalid_grant') {
        grantRevoked = true
        throw new GmailInvalidGrantError()
      }
      // Google answers `{ error, error_description }`, never a token
      throw new Error(`Google's token endpoint answered ${response.status}${body?.error ? `: ${body.error}` : ''}`)
    }
    kept = { value: body.access_token, expiresAt: now() + ((body.expires_in ?? 3600) - 60) * 1000 }
    return kept.value
  }

  const post = async (raw: string, token: string) => await fetchImpl(GMAIL_SEND_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw }),
    signal: AbortSignal.timeout(TIMEOUT_MS)
  })

  return {
    async send (message) {
      const raw = Buffer.from(buildMimeMessage(from, message, boundary?.()), 'utf8').toString('base64url')
      let response = await post(raw, await accessToken())
      // The kept access token was revoked or expired early: get a new one and try once more
      if (response.status === 401) response = await post(raw, await accessToken(true))
      if (!response.ok) {
        // `{ error: { code, message } }`: the daily sending limit, a suspended account. Never the
        // token or the recipient's address
        const body = await response.json().catch(() => null) as { error?: { message?: string } } | null
        throw new Error(`Gmail answered ${response.status}${body?.error?.message ? `: ${body.error.message}` : ''}`)
      }
    }
  }
}

// A header line must stay one line: a line break in a value could add headers of its own
function headerValue (name: string, value: string) {
  if (/[\r\n]/.test(value)) throw new Error(`Invalid ${name} header: it contains a line break`)
  return value
}

// RFC 2047 encoded words for a non-ASCII value, each at most 75 characters and never splitting a
// character, folded onto continuation lines
export function encodeHeaderWords (value: string) {
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7e]*$/.test(value)) return value
  const words: string[] = []
  let chunk = ''
  for (const char of value) {
    // 45 bytes of UTF-8 are 60 characters of base64, plus `=?UTF-8?B?` and `?=`
    if (Buffer.byteLength(chunk + char) > 45) {
      words.push(chunk)
      chunk = ''
    }
    chunk += char
  }
  words.push(chunk)
  return words.map((word) => `=?UTF-8?B?${Buffer.from(word, 'utf8').toString('base64')}?=`).join('\r\n ')
}

// Base64 body lines of 76 characters, as MIME requires
const base64Lines = (text: string) => Buffer.from(text, 'utf8').toString('base64').replace(/.{76}(?=.)/g, '$&\r\n')

// The email as Gmail wants it: multipart/alternative with the text part first and the HTML part
// last (the one mail clients prefer), both base64 in UTF-8 so any character survives
export function buildMimeMessage (from: string, { to, subject, html, text, headers = {} }: EmailMessage, boundary = `codehired-${randomUUID()}`) {
  const lines = [
    `From: ${headerValue('From', from)}`,
    `To: ${headerValue('To', to)}`,
    `Subject: ${encodeHeaderWords(headerValue('Subject', subject))}`,
    ...Object.entries(headers).map(([name, value]) => `${headerValue('header name', name)}: ${headerValue(name, value)}`),
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(text),
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(html),
    `--${boundary}--`,
    ''
  ]
  return lines.join('\r\n')
}

// Development and the end-to-end tests (#182): each message is written to `dir` as a JSON file
// instead of being sent, so the verification link can be opened from there. Never in production
// (CONFIG.MAIL_OUTBOX_DIR is unset there).
export function createOutboxMailer (dir: string): Mailer {
  return {
    async send (message) {
      await mkdir(dir, { recursive: true })
      const file = `${new Date().toISOString().replaceAll(':', '-')}-${randomUUID()}.json`
      await writeFile(join(dir, file), JSON.stringify(message, null, 2))
      console.log(`Email written to ${join(dir, file)} (MAIL_OUTBOX_DIR): nothing was sent`)
    }
  }
}

export interface MailerSettings {
  GMAIL_CLIENT_ID?: string
  GMAIL_CLIENT_SECRET?: string
  GMAIL_REFRESH_TOKEN?: string
  RESEND_API_KEY?: string
  FROM?: string
}

export type MailerChoice =
  | { provider: 'gmail' | 'resend', mailer: Mailer }
  | { provider: null, missing: string[] }

const GMAIL_SETTINGS = ['GMAIL_CLIENT_ID', 'GMAIL_CLIENT_SECRET', 'GMAIL_REFRESH_TOKEN'] as const

// Gmail when its three settings are set, else Resend when its key is, else nothing (with what to set)
export function chooseMailer (settings: MailerSettings, fetchImpl: typeof fetch = fetch): MailerChoice {
  const { GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN, RESEND_API_KEY, FROM } = settings
  const gmailMissing = GMAIL_SETTINGS.filter((name) => !settings[name])
  const provider = gmailMissing.length === 0 ? 'gmail' : RESEND_API_KEY ? 'resend' : null
  if (!provider || !FROM) {
    // Half a Gmail setup names what it lacks; nothing at all names both ways
    const missing = provider
      ? []
      : gmailMissing.length < GMAIL_SETTINGS.length ? [...gmailMissing] : [`${GMAIL_SETTINGS.join(', ')} (or RESEND_API_KEY)`]
    return { provider: null, missing: FROM ? missing : [...missing, 'ALERTS_FROM'] }
  }
  const mailer = provider === 'gmail'
    ? createGmailMailer({
      clientId: GMAIL_CLIENT_ID!, clientSecret: GMAIL_CLIENT_SECRET!, refreshToken: GMAIL_REFRESH_TOKEN!, from: FROM, fetch: fetchImpl
    })
    : createResendMailer({ apiKey: RESEND_API_KEY!, from: FROM, fetch: fetchImpl })
  return { provider, mailer }
}
