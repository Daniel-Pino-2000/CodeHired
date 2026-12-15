import disposableDomains from './disposable-domains.json' with { type: 'json' }

// Throwaway inbox services (mailinator.com, 10minutemail.com...) that sign-up turns down (#182).
// The list is https://github.com/disposable-email-domains/disposable-email-domains (CC0), kept in
// the repository: `pnpm --filter @codehired/api disposable:update` refreshes it. No list is ever
// complete: verifying the address by email is the real protection, this only adds friction.
const DISPOSABLE = new Set<string>(disposableDomains)

const GMAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com'])

export const isGmail = (email: string) => GMAIL_DOMAINS.has(email.slice(email.lastIndexOf('@') + 1))

// The mailbox an address reaches, so sign-up can tell that `a.b+1@gmail.com` is `ab@gmail.com`:
// Gmail ignores dots and anything after `+` before the @, and `googlemail.com` is the same
// mailbox. Every other address is its own key, since other providers treat dots (and sometimes
// `+`) as part of the address. Migration 025 computes the same key in SQL for older accounts.
// `email` is already trimmed and lowercased by the schema.
export function emailKey (email: string) {
  if (!isGmail(email)) return email
  const at = email.lastIndexOf('@')
  const local = email.slice(0, at).split('+')[0].replaceAll('.', '')
  return `${local}@gmail.com`
}

// True for a listed domain and for any of its subdomains (`x.mailinator.com`). `email` is already
// trimmed and lowercased by the schema.
export function isDisposableEmail (email: string) {
  const domain = email.slice(email.lastIndexOf('@') + 1).replace(/\.$/, '')
  const labels = domain.split('.')
  // `a.b.mailinator.com`, `b.mailinator.com`, `mailinator.com`; never the bare top-level domain
  for (let i = 0; i < labels.length - 1; i++) {
    if (DISPOSABLE.has(labels.slice(i).join('.'))) return true
  }
  return false
}
