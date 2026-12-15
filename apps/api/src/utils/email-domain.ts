import disposableDomains from './disposable-domains.json' with { type: 'json' }

// Throwaway inbox services (mailinator.com, 10minutemail.com...) that sign-up turns down (#182).
// The list is https://github.com/disposable-email-domains/disposable-email-domains (CC0), kept in
// the repository: `pnpm --filter @codehired/api disposable:update` refreshes it. No list is ever
// complete: verifying the address by email is the real protection, this only adds friction.
const DISPOSABLE = new Set<string>(disposableDomains)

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
