-- Migration 119: a saved identity version on each equipment notebook (#6177, finding F9
-- of the #6166 review; owner decision 2026-11-28, "Save an identity version").
--
-- The subject question (#6146, src/capabilities/subject-question.ts) asks the technician
-- whether a question is about this machine and saves the answer under a key built from the
-- notebook's maker, model, catalog number and ticked numbers. A change that is later undone
-- (a catalog number set and then cleared) puts those values back exactly as they were, so
-- the old key and the old answer came back with them. This column counts every real change
-- to the maker, model or catalog number; the key now carries the count, so an undone change
-- still leaves a different key and an earlier answer no longer counts.
--
-- What counts as a change matches what the key compares: missing and empty are the same
-- (the key reads both as ""), so writing '' over NULL, or the same value again, does not
-- move the count. One write that changes several of the three moves it by one.
--
-- The count belongs to the trigger: it is always the old count plus one or zero, so no
-- write path can lower or reset it. It fires on every write that names one of the three
-- columns or the count itself, from any writer (the notebook edit, the identity card, the
-- nameplate adoption). A write that names none of them leaves the count where it was.
--
-- Additive: existing rows start at 0. No grant is needed (migration 073 grants the table to
-- factorylm_app; the trigger only sets the new row's own column). Idempotent; one transaction.
BEGIN;

ALTER TABLE equipment_notebooks
  ADD COLUMN IF NOT EXISTS identity_revision INTEGER NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION count_notebook_identity_revision() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.identity_revision := OLD.identity_revision + CASE
    WHEN coalesce(NEW.manufacturer, '') <> coalesce(OLD.manufacturer, '')
      OR coalesce(NEW.model, '') <> coalesce(OLD.model, '')
      OR coalesce(NEW.catalog_number, '') <> coalesce(OLD.catalog_number, '')
    THEN 1 ELSE 0 END;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS equipment_notebooks_identity_revision ON equipment_notebooks;
CREATE TRIGGER equipment_notebooks_identity_revision
  BEFORE UPDATE OF manufacturer, model, catalog_number, identity_revision ON equipment_notebooks
  FOR EACH ROW
  EXECUTE FUNCTION count_notebook_identity_revision();

COMMIT;
