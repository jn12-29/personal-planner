CREATE TABLE change_sets (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL CHECK (json_valid(data)),
  state TEXT GENERATED ALWAYS AS (json_extract(data, '$.state')) STORED NOT NULL,
  command_id TEXT GENERATED ALWAYS AS (json_extract(data, '$.execution.identity.commandId')) STORED
) STRICT;

CREATE UNIQUE INDEX one_open_change_set ON change_sets(state) WHERE state = 'open';
CREATE UNIQUE INDEX executed_change_set ON change_sets(command_id) WHERE command_id IS NOT NULL;
