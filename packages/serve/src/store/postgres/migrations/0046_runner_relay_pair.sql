-- Existing runners publish a complete relay address or neither field. Enforce
-- the same rule on new writes, then validate old rows after commit so the
-- table scan does not hold the exclusive lock taken by ALTER TABLE.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'runners'::regclass AND conname = 'runners_relay_pair') THEN
    ALTER TABLE runners ADD CONSTRAINT runners_relay_pair CHECK ((host IS NULL) = (port IS NULL)) NOT VALID;
  END IF;
END
$$;

UPDATE store_meta SET schema_version = 46 WHERE singleton = 1;
