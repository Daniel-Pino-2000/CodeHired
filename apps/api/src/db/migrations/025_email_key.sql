-- One account per Gmail inbox.
--
-- Gmail ignores dots and anything after `+` in the part before the @, and `googlemail.com` is the
-- same mailbox, so `a.b+1@gmail.com` reaches `ab@gmail.com`. `email_key` is the address with
-- those differences taken out (`emailKey` in src/utils/email-domain.ts does the same for new
-- accounts). Sign-up turns down an address whose key an account already has. The address the user
-- typed stays in `email`: it is still the one they sign in with and the one emails go to.
--
-- Only Gmail: other providers treat dots, and sometimes `+`, as part of the address.
-- Not unique: accounts made before this may already share a key, and they keep working.
ALTER TABLE users ADD COLUMN email_key TEXT;
UPDATE users SET email_key = CASE
  WHEN substr(email, instr(email, '@') + 1) IN ('gmail.com', 'googlemail.com') THEN
    replace(
      substr(email, 1, CASE
        WHEN instr(substr(email, 1, instr(email, '@') - 1), '+') > 0 THEN instr(email, '+') - 1
        ELSE instr(email, '@') - 1
      END),
      '.', ''
    ) || '@gmail.com'
  ELSE email
END;
CREATE INDEX IF NOT EXISTS idx_users_email_key ON users (email_key);
