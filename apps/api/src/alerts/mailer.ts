// Sends the job alert emails (#22). Resend's HTTP API in production; tests pass a fake that keeps
// the messages instead.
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

export function createResendMailer ({ apiKey, from, fetch: fetchImpl = fetch }: ResendOptions): Mailer {
  return {
    async send ({ to, subject, html, text, headers }) {
      const response = await fetchImpl(RESEND_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to: [to], subject, html, text, headers }),
        signal: AbortSignal.timeout(15_000)
      })
      if (!response.ok) {
        // Resend answers `{ name, message }`; never echo the key or the address
        const body = await response.json().catch(() => null) as { message?: string } | null
        throw new Error(`Resend answered ${response.status}${body?.message ? `: ${body.message}` : ''}`)
      }
    }
  }
}
