CREATE TABLE records (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL CHECK (json_valid(data)),
  body TEXT GENERATED ALWAYS AS (json_extract(data, '$.body')) STORED NOT NULL,
  occurred_on TEXT GENERATED ALWAYS AS (json_extract(data, '$.occurredOn')) STORED,
  triaged INTEGER GENERATED ALWAYS AS (json_extract(data, '$.triaged')) STORED NOT NULL,
  created_at TEXT GENERATED ALWAYS AS (json_extract(data, '$.createdAt')) STORED NOT NULL,
  deleted_at TEXT GENERATED ALWAYS AS (json_extract(data, '$.deletedAt')) STORED
) STRICT;

CREATE INDEX records_chronology ON records(deleted_at, created_at DESC, id);
CREATE INDEX records_inbox ON records(triaged, created_at DESC, id) WHERE deleted_at IS NULL;

CREATE TABLE record_links (
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  role TEXT NOT NULL CHECK (role IN ('related', 'source')),
  PRIMARY KEY (record_id, item_id)
) STRICT;

CREATE INDEX record_links_item ON record_links(item_id, record_id);
