DROP INDEX one_open_change_set;
CREATE INDEX pending_batches ON change_sets(state) WHERE state = 'open';

ALTER TABLE meta ADD COLUMN review_revision INTEGER NOT NULL DEFAULT 0;
CREATE TRIGGER change_insert AFTER INSERT ON change_sets BEGIN
  UPDATE meta SET review_revision = review_revision + 1;
END;
CREATE TRIGGER change_update AFTER UPDATE ON change_sets BEGIN
  UPDATE meta SET review_revision = review_revision + 1;
END;
