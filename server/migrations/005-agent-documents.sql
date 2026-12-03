CREATE TABLE agent_documents (
  name TEXT PRIMARY KEY CHECK (name IN ('AGENTS.md','MEMORY.md')),
  body TEXT NOT NULL,
  version TEXT NOT NULL
) STRICT;
