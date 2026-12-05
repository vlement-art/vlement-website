-- Optional return-cost estimate, made-to-order flag and email-sent date on quotes. Additive only; no existing rows change.
ALTER TABLE quotes ADD COLUMN max_return_cost REAL;
ALTER TABLE quotes ADD COLUMN made_to_order INTEGER NOT NULL DEFAULT 0;
ALTER TABLE quotes ADD COLUMN emailed_at TEXT;
