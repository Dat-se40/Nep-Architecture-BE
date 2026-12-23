ALTER TABLE nep.contact_messages ADD COLUMN handled_at TIMESTAMPTZ(6);

REVOKE ALL ON nep.contact_messages FROM PUBLIC, anon, authenticated;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nep_api') THEN
    GRANT SELECT, INSERT, UPDATE (handled_at) ON nep.contact_messages TO nep_api;
    GRANT USAGE ON SEQUENCE nep.contact_messages_id_seq TO nep_api;
  END IF;
END $$;
