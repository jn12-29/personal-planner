CREATE TABLE meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  epoch TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE workspace_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  value TEXT NOT NULL CHECK (json_valid(value))
) STRICT;

CREATE TABLE recurrence_series (
  id TEXT PRIMARY KEY,
  body TEXT NOT NULL CHECK (json_valid(body))
) STRICT;

CREATE TABLE items (
  id TEXT PRIMARY KEY,
  body TEXT NOT NULL CHECK (json_valid(body)),
  title TEXT GENERATED ALWAYS AS (json_extract(body, '$.title')) STORED NOT NULL
    CHECK (length(title) BETWEEN 1 AND 500),
  parent_id TEXT GENERATED ALWAYS AS (json_extract(body, '$.parentId')) STORED
    REFERENCES items(id) DEFERRABLE INITIALLY DEFERRED CHECK (parent_id IS NULL OR parent_id != id),
  attention TEXT GENERATED ALWAYS AS (json_extract(body, '$.attention')) STORED NOT NULL
    CHECK (attention IN ('inbox', 'now', 'next', 'later', 'none')),
  lifecycle TEXT GENERATED ALWAYS AS (json_extract(body, '$.lifecycle')) STORED NOT NULL
    CHECK (lifecycle IN ('open', 'waiting', 'done', 'cancelled')),
  sibling_rank INTEGER GENERATED ALWAYS AS (json_extract(body, '$.siblingRank')) STORED NOT NULL,
  attention_rank INTEGER GENERATED ALWAYS AS (json_extract(body, '$.attentionRank')) STORED NOT NULL,
  planned_date TEXT GENERATED ALWAYS AS (json_extract(body, '$.plannedDate')) STORED,
  due_date TEXT GENERATED ALWAYS AS (json_extract(body, '$.dueDate')) STORED,
  followup_date TEXT GENERATED ALWAYS AS (json_extract(body, '$.followupDate')) STORED,
  series_id TEXT GENERATED ALWAYS AS (json_extract(body, '$.seriesId')) STORED
    REFERENCES recurrence_series(id) DEFERRABLE INITIALLY DEFERRED,
  occurrence_key TEXT GENERATED ALWAYS AS (json_extract(body, '$.occurrenceKey')) STORED,
  ended_at TEXT GENERATED ALWAYS AS (json_extract(body, '$.endedAt')) STORED,
  deleted_at TEXT GENERATED ALWAYS AS (json_extract(body, '$.deletedAt')) STORED,
  delete_batch_id TEXT GENERATED ALWAYS AS (json_extract(body, '$.deleteBatchId')) STORED,
  revision INTEGER GENERATED ALWAYS AS (json_extract(body, '$.revision')) STORED NOT NULL,
  CHECK ((deleted_at IS NULL) = (delete_batch_id IS NULL)),
  CHECK ((ended_at IS NULL) = (lifecycle IN ('open', 'waiting'))),
  CHECK ((series_id IS NULL) = (occurrence_key IS NULL))
) STRICT;

CREATE INDEX items_tree ON items(parent_id, deleted_at, sibling_rank, id);
CREATE INDEX items_attention ON items(attention, lifecycle, deleted_at, attention_rank, id);
CREATE INDEX items_active ON items(deleted_at, lifecycle, id);
CREATE INDEX items_history ON items(lifecycle, ended_at DESC, id);
CREATE INDEX items_trash ON items(delete_batch_id, deleted_at DESC, id);
CREATE INDEX items_planned ON items(planned_date) WHERE deleted_at IS NULL;
CREATE INDEX items_due ON items(due_date) WHERE deleted_at IS NULL;
CREATE INDEX items_followup ON items(followup_date) WHERE deleted_at IS NULL AND lifecycle = 'waiting';
CREATE UNIQUE INDEX series_occurrence ON items(series_id, occurrence_key) WHERE series_id IS NOT NULL;
CREATE UNIQUE INDEX series_active ON items(series_id)
  WHERE series_id IS NOT NULL AND deleted_at IS NULL AND lifecycle IN ('open', 'waiting');

CREATE TABLE operations (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  revision INTEGER NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  result TEXT,
  changes TEXT,
  undoable INTEGER NOT NULL CHECK (undoable IN (0, 1))
) STRICT;

CREATE INDEX operations_age ON operations(created_at);
