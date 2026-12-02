CREATE INDEX records_home ON records(created_at DESC, id)
WHERE deleted_at IS NULL AND json_extract(data, '$.remindOnHome') = 1;
