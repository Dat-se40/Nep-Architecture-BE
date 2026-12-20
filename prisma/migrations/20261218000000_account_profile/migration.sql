-- Existing Auth accounts have no verified terms record. Editing a profile
-- must not invent an acceptance date or overwrite an existing acceptance.
ALTER TABLE nep.profiles
  ALTER COLUMN terms_version DROP NOT NULL,
  ALTER COLUMN terms_accepted_at DROP NOT NULL,
  ADD CONSTRAINT profiles_terms_pair CHECK (
    (terms_version IS NULL) = (terms_accepted_at IS NULL)
  );

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'nep_api') THEN
    GRANT SELECT (id, display_name, bio), INSERT (id, display_name, bio),
          UPDATE (display_name, bio) ON nep.profiles TO nep_api;
  END IF;
END $$;
