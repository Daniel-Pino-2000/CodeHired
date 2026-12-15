-- Skills that aren't in the technology dictionary (#181): "Terraform", "Figma". A JSON array of
-- names as the user typed them, kept apart from `skills` (dictionary slugs), because only slugs can
-- match the technologies jobs are tagged with. Shown on the profile; never used to match jobs.
ALTER TABLE profiles ADD COLUMN other_skills TEXT NOT NULL DEFAULT '[]';
