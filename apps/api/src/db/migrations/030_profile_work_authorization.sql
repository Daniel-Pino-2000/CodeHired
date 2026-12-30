-- What the user chose to say about working in the US (#358): citizenship, a Green Card, another
-- authorization, or that they need sponsorship. Optional and sensitive: NULL is "prefer not to say",
-- the default, and nothing ever fills it in for them. The fit check and the digest compare it with
-- what a posting requires, in code; it never reaches an AI model or a log.
ALTER TABLE profiles ADD COLUMN work_authorization TEXT
  CHECK (work_authorization IN ('us_citizen', 'permanent_resident', 'other_authorization', 'needs_sponsorship'));
