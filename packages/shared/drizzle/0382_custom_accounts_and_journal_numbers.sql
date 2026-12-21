-- Migration 0382: custom chart of accounts + automatic journal numbers (ticket 2026-12-21).
--
-- 1. accounts.description: what the account is for.
-- 2. gl_removed_default_accounts: default accounts a company deleted. The boot
--    seeder skips them, otherwise every restart would bring them back.
-- 3. journal_entries.reference_number: ACC-JV-<accounting year>-<sequence>, e.g.
--    ACC-JV-2026-001. One sequence per company per accounting year, starting at
--    001 each year. Assigned by a trigger so no insert path can forget it, and
--    never changed afterwards. The accounting year is the start year of the
--    fiscal year that holds the posting date, else the posting date's year.

ALTER TABLE accounts ADD COLUMN IF NOT EXISTS description text;
ALTER TABLE accounts_history ADD COLUMN IF NOT EXISTS description text;

CREATE TABLE IF NOT EXISTS gl_removed_default_accounts (
  group_id   uuid REFERENCES branch_groups (id),
  code       text NOT NULL,
  removed_by uuid,
  removed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (group_id, code)
);

ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS reference_number text;
ALTER TABLE journal_entries_history ADD COLUMN IF NOT EXISTS reference_number text;

CREATE TABLE IF NOT EXISTS journal_number_counters (
  group_id    uuid REFERENCES branch_groups (id),
  year        integer NOT NULL,
  last_number integer NOT NULL,
  UNIQUE NULLS NOT DISTINCT (group_id, year)
);

CREATE OR REPLACE FUNCTION yannis_journal_accounting_year(_group_id uuid, _posting_date date)
RETURNS integer AS $$
  SELECT COALESCE(
    (SELECT EXTRACT(YEAR FROM f.start_date)::int
       FROM fiscal_years f
      WHERE f.group_id IS NOT DISTINCT FROM _group_id
        AND _posting_date BETWEEN f.start_date AND f.end_date
      ORDER BY f.start_date, f.id
      LIMIT 1),
    EXTRACT(YEAR FROM _posting_date)::int
  );
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION yannis_format_journal_number(_year integer, _n integer)
RETURNS text AS $$
  -- Pads to 3 digits; 1000 and above keep all their digits.
  SELECT 'ACC-JV-' || _year || '-' || lpad(_n::text, GREATEST(3, length(_n::text)), '0');
$$ LANGUAGE sql IMMUTABLE;

-- Number the existing entries, oldest first. The actor stamp is off for this one
-- update, or it would blank who last changed each entry.
ALTER TABLE journal_entries DISABLE TRIGGER trg_journal_entries_stamp_actor;

WITH numbered AS (
  SELECT y.id, y.year,
         row_number() OVER (PARTITION BY y.group_id, y.year ORDER BY y.entry_number)::int AS n
  FROM (
    SELECT id, group_id, entry_number, yannis_journal_accounting_year(group_id, posting_date) AS year
    FROM journal_entries
  ) y
)
UPDATE journal_entries j
SET reference_number = yannis_format_journal_number(numbered.year, numbered.n)
FROM numbered
WHERE numbered.id = j.id AND j.reference_number IS NULL;

ALTER TABLE journal_entries ENABLE TRIGGER trg_journal_entries_stamp_actor;

INSERT INTO journal_number_counters (group_id, year, last_number)
SELECT group_id, yannis_journal_accounting_year(group_id, posting_date), count(*)::int
FROM journal_entries
GROUP BY 1, 2
ON CONFLICT DO NOTHING;

CREATE UNIQUE INDEX IF NOT EXISTS journal_entries_group_reference_uidx
  ON journal_entries (group_id, reference_number) NULLS NOT DISTINCT
  WHERE reference_number IS NOT NULL;

CREATE OR REPLACE FUNCTION yannis_journal_reference_number() RETURNS trigger AS $$
DECLARE
  _year integer;
  _n integer;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.reference_number IS DISTINCT FROM OLD.reference_number THEN
      RAISE EXCEPTION 'A journal reference number cannot be changed.';
    END IF;
    RETURN NEW;
  END IF;

  _year := yannis_journal_accounting_year(NEW.group_id, NEW.posting_date);
  -- The counter row stays locked until commit: no duplicates, and a rolled back
  -- entry gives its number back.
  INSERT INTO journal_number_counters AS c (group_id, year, last_number)
  VALUES (NEW.group_id, _year, 1)
  ON CONFLICT (group_id, year) DO UPDATE SET last_number = c.last_number + 1
  RETURNING c.last_number INTO _n;

  NEW.reference_number := yannis_format_journal_number(_year, _n);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_journal_entries_reference_number ON journal_entries;
CREATE TRIGGER trg_journal_entries_reference_number
  BEFORE INSERT OR UPDATE OF reference_number ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION yannis_journal_reference_number();
