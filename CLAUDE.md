# CodeHired: rules for Claude sessions

## Never share an account, key or quota with another app

CodeHired gets its own credentials for every outside service. Never reuse, copy or point at
credentials that belong to the owner's other apps, above all **TreasuredWord**
(`AndroidStudioProjects/BibleApp`). That includes its Gmail account and Google Cloud project,
its OAuth clients and refresh tokens, its Resend, Groq and other API keys, and its database.

- **Why:** free tiers are counted per account or per key. Sharing one would let CodeHired's job
  alerts or agent calls use up TreasuredWord's daily limits (Gmail's ~500 emails a day, Groq's
  request quota) and break its emails and features. A revoked or rotated secret would also break
  both apps at once.
- **Reading another app's code for reference is fine:** port the approach, never the values.
- **If the owner asks** for a secret from another app, say why it shouldn't be shared, and point
  to the separate setup (for Gmail: the README's "Job alerts with Gmail", which uses a Gmail
  account and Google Cloud project made just for CodeHired).
- **Never copy secret values** from another project's files (`.env`, `application.conf`, Render
  or Vercel settings) into this repo, its GitHub secrets or its Vercel project.
