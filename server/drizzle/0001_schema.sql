-- ─────────────────────────────────────────────────────────────────────────────
-- Aegis AI — complete database schema (single migration).
--
-- This one file creates a fresh database AND upgrades a database created by the
-- old 0001_init.sql + 0002_schema_consolidation.sql. Every statement is
-- idempotent, so re-running it is safe. Requires pgvector >= 0.7 (Neon ships it).
-- ─────────────────────────────────────────────────────────────────────────────

CREATE EXTENSION IF NOT EXISTS vector;

CREATE EXTENSION IF NOT EXISTS vector;

-- owners
CREATE TABLE IF NOT EXISTS owners (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  password_hash text NOT NULL,
  salt text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- settings
CREATE TABLE IF NOT EXISTS settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- secrets
CREATE TABLE IF NOT EXISTS secrets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  kind text NOT NULL DEFAULT 'generic',
  ciphertext text NOT NULL,
  iv text NOT NULL,
  auth_tag text NOT NULL,
  allowed_domains text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- projects
CREATE TABLE IF NOT EXISTS projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  instructions text NOT NULL DEFAULT '',
  default_model text,
  permission_mode text NOT NULL DEFAULT 'smart',
  archived boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- conversations
CREATE TABLE IF NOT EXISTS conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid REFERENCES projects(id) ON DELETE SET NULL,
  title text NOT NULL DEFAULT 'New chat',
  summary text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- messages
CREATE TABLE IF NOT EXISTS messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  parent_id uuid,
  role text NOT NULL,
  content text NOT NULL DEFAULT '',
  reasoning text,
  tool_call_id text,
  tool_calls jsonb,
  order_num integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id);
CREATE INDEX IF NOT EXISTS idx_messages_parent ON messages(parent_id);

-- files
CREATE TABLE IF NOT EXISTS files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid REFERENCES projects(id) ON DELETE SET NULL,
  name text NOT NULL,
  path text NOT NULL DEFAULT '',
  key text NOT NULL,
  bucket text NOT NULL,
  size bigint NOT NULL DEFAULT 0,
  mime text NOT NULL DEFAULT 'application/octet-stream',
  hash text,
  version integer NOT NULL DEFAULT 1,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_files_project ON files(project_id);

CREATE TABLE IF NOT EXISTS file_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  file_id uuid NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  version integer NOT NULL,
  key text NOT NULL,
  size bigint NOT NULL DEFAULT 0,
  hash text,
  mime text NOT NULL DEFAULT 'application/octet-stream',
  operation text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_file_versions_uniq ON file_versions(file_id, version);

-- knowledge bases & chunks
CREATE TABLE IF NOT EXISTS knowledge_bases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
  name text NOT NULL,
  embedding_dim integer NOT NULL DEFAULT 1536,
  reranker jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS knowledge_chunks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kb_id uuid NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
  source_name text NOT NULL,
  chunk_index integer NOT NULL DEFAULT 0,
  content text NOT NULL,
  search_text text NOT NULL DEFAULT '',
  embedding vector,
  tokens integer NOT NULL DEFAULT 0,
  meta jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_chunks_kb ON knowledge_chunks(kb_id);
CREATE INDEX IF NOT EXISTS idx_chunks_search ON knowledge_chunks USING gin (to_tsvector('simple', search_text));

-- memory
CREATE TABLE IF NOT EXISTS memories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope text NOT NULL,
  project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
  conversation_id uuid REFERENCES conversations(id) ON DELETE CASCADE,
  content text NOT NULL,
  embedding vector,
  last_recalled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope);
CREATE INDEX IF NOT EXISTS idx_memories_src ON memories(project_id, conversation_id);

-- skills
CREATE TABLE IF NOT EXISTS skills (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  description text NOT NULL DEFAULT '',
  base_path text NOT NULL,
  skill_md text NOT NULL DEFAULT '',
  files jsonb NOT NULL DEFAULT '{}',
  agent_ids text[] NOT NULL DEFAULT '{}',
  models text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- MCP servers
CREATE TABLE IF NOT EXISTS mcp_servers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  transport text NOT NULL DEFAULT 'http',
  url text NOT NULL,
  headers_secret_id uuid,
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- agents
CREATE TABLE IF NOT EXISTS agents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid REFERENCES projects(id) ON DELETE SET NULL,
  name text NOT NULL,
  instructions text NOT NULL DEFAULT '',
  model text,
  permission_mode text NOT NULL DEFAULT 'smart',
  enabled boolean NOT NULL DEFAULT true,
  temperature real,
  top_p real,
  max_tokens integer,
  preset text,
  tools text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);

-- tasks
CREATE TABLE IF NOT EXISTS tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id uuid REFERENCES agents(id) ON DELETE SET NULL,
  project_id uuid REFERENCES projects(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'pending',
  priority integer NOT NULL DEFAULT 0,
  concurrency_group text,
  depends_on text[] NOT NULL DEFAULT '{}',
  payload jsonb NOT NULL DEFAULT '{}',
  attempts integer NOT NULL DEFAULT 0,
  lease_token text,
  lease_expires_at timestamptz,
  result jsonb,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, priority);
CREATE INDEX IF NOT EXISTS idx_tasks_agent ON tasks(agent_id);

-- group chats
CREATE TABLE IF NOT EXISTS group_chats (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  mode text NOT NULL DEFAULT 'round_robin',
  agent_ids text[] NOT NULL DEFAULT '{}',
  moderated_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS group_chat_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_id uuid NOT NULL REFERENCES group_chats(id) ON DELETE CASCADE,
  agent_id uuid,
  author_kind text NOT NULL,
  content text NOT NULL,
  mention_agent_ids text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_chat_msgs ON group_chat_messages(chat_id);

-- approvals
CREATE TABLE IF NOT EXISTS approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id uuid,
  tool text NOT NULL,
  input jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  decision_token text,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz
);

-- schedules
CREATE TABLE IF NOT EXISTS schedules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  kind text NOT NULL,
  tz text NOT NULL DEFAULT 'UTC',
  cron_expr text,
  interval_minutes integer,
  hour integer,
  minute integer NOT NULL DEFAULT 0,
  weekday integer,
  at_time timestamptz,
  payload jsonb NOT NULL DEFAULT '{}',
  next_run_at timestamptz,
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_schedules_next ON schedules(next_run_at);

-- job runs
CREATE TABLE IF NOT EXISTS job_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  schedule_id uuid REFERENCES schedules(id) ON DELETE CASCADE,
  scheduled_for timestamptz NOT NULL,
  lease_token text,
  lease_expires_at timestamptz,
  status text NOT NULL DEFAULT 'running',
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_job_runs_uniq ON job_runs(schedule_id, scheduled_for);

-- usage
CREATE TABLE IF NOT EXISTS usage_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  day text NOT NULL,
  model text,
  conversation_id uuid,
  project_id uuid,
  kind text NOT NULL DEFAULT 'chat',
  prompt_tokens integer NOT NULL DEFAULT 0,
  completion_tokens integer NOT NULL DEFAULT 0,
  cost_usd numeric(14,6) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_usage_day ON usage_events(day);
CREATE INDEX IF NOT EXISTS idx_usage_conv ON usage_events(conversation_id);
CREATE INDEX IF NOT EXISTS idx_usage_kind ON usage_events(kind);

CREATE TABLE IF NOT EXISTS spend_caps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope text NOT NULL,
  limit_usd numeric(14,6) NOT NULL,
  warning_pct integer NOT NULL DEFAULT 80,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS backups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  s3_key text NOT NULL,
  size bigint NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'created',
  created_at timestamptz NOT NULL DEFAULT now()
);

-- folders (project directory tree)
CREATE TABLE IF NOT EXISTS folders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
  name text NOT NULL,
  parent_id uuid,
  path text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_folders_project ON folders(project_id);

-- login throttling
CREATE TABLE IF NOT EXISTS auth_attempts (
  key text PRIMARY KEY,
  failures integer NOT NULL DEFAULT 0,
  window_start timestamptz NOT NULL DEFAULT now(),
  locked_until timestamptz
);

-- API tokens (Bearer auth for MCP / A2A / automation clients)
CREATE TABLE IF NOT EXISTS api_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  prefix text NOT NULL,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ── upgrades for databases created by the old two-file migration ────────────

ALTER TABLE conversations ADD COLUMN IF NOT EXISTS compressed_before integer NOT NULL DEFAULT 0;
ALTER TABLE owners ADD COLUMN IF NOT EXISTS session_version integer NOT NULL DEFAULT 1;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS tool_name text;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS attachments jsonb;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS usage jsonb;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS temperature real;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS top_p real;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS max_tokens integer;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS preset text;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS tools text[] NOT NULL DEFAULT '{}';
ALTER TABLE skills ADD COLUMN IF NOT EXISTS agent_ids text[] NOT NULL DEFAULT '{}';
ALTER TABLE skills ADD COLUMN IF NOT EXISTS models text[] NOT NULL DEFAULT '{}';
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS project_id uuid;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS conversation_id uuid;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'tool';
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS answer text;

-- permission modes: only readonly | smart | root are valid ('ask' was a dead value)
ALTER TABLE projects ALTER COLUMN permission_mode SET DEFAULT 'smart';
ALTER TABLE agents ALTER COLUMN permission_mode SET DEFAULT 'smart';
UPDATE projects SET permission_mode = 'smart' WHERE permission_mode NOT IN ('readonly', 'smart', 'root');
UPDATE agents SET permission_mode = 'smart' WHERE permission_mode NOT IN ('readonly', 'smart', 'root');

-- single owner: keep the oldest row, then enforce it
DELETE FROM owners WHERE id NOT IN (SELECT id FROM owners ORDER BY created_at ASC LIMIT 1);
CREATE UNIQUE INDEX IF NOT EXISTS idx_owners_singleton ON owners ((true));

-- secret names are lookup keys: make them unique (rename older duplicates)
UPDATE secrets s SET name = s.name || '-' || left(s.id::text, 8)
  WHERE EXISTS (SELECT 1 FROM secrets o WHERE o.name = s.name AND (o.created_at, o.id) > (s.created_at, s.id));
CREATE UNIQUE INDEX IF NOT EXISTS idx_secrets_name ON secrets(name);

-- one cap per scope
DELETE FROM spend_caps s WHERE EXISTS (SELECT 1 FROM spend_caps o WHERE o.scope = s.scope AND (o.created_at, o.id) > (s.created_at, s.id));
CREATE UNIQUE INDEX IF NOT EXISTS idx_spend_caps_scope ON spend_caps(scope);

-- embeddings: untyped vector column + one partial index per dimension
DROP INDEX IF EXISTS idx_chunks_hnsw_1536;
DROP INDEX IF EXISTS idx_memories_hnsw_1536;
ALTER TABLE knowledge_chunks ALTER COLUMN embedding TYPE vector;
ALTER TABLE memories ALTER COLUMN embedding TYPE vector;
CREATE INDEX IF NOT EXISTS idx_chunks_emb_384  ON knowledge_chunks USING hnsw ((embedding::vector(384))  vector_cosine_ops) WHERE vector_dims(embedding) = 384;
CREATE INDEX IF NOT EXISTS idx_chunks_emb_768  ON knowledge_chunks USING hnsw ((embedding::vector(768))  vector_cosine_ops) WHERE vector_dims(embedding) = 768;
CREATE INDEX IF NOT EXISTS idx_chunks_emb_1024 ON knowledge_chunks USING hnsw ((embedding::vector(1024)) vector_cosine_ops) WHERE vector_dims(embedding) = 1024;
CREATE INDEX IF NOT EXISTS idx_chunks_emb_1536 ON knowledge_chunks USING hnsw ((embedding::vector(1536)) vector_cosine_ops) WHERE vector_dims(embedding) = 1536;
CREATE INDEX IF NOT EXISTS idx_chunks_emb_3072 ON knowledge_chunks USING hnsw ((embedding::halfvec(3072)) halfvec_cosine_ops) WHERE vector_dims(embedding) = 3072;
CREATE INDEX IF NOT EXISTS idx_memories_emb_384  ON memories USING hnsw ((embedding::vector(384))  vector_cosine_ops) WHERE vector_dims(embedding) = 384;
CREATE INDEX IF NOT EXISTS idx_memories_emb_768  ON memories USING hnsw ((embedding::vector(768))  vector_cosine_ops) WHERE vector_dims(embedding) = 768;
CREATE INDEX IF NOT EXISTS idx_memories_emb_1024 ON memories USING hnsw ((embedding::vector(1024)) vector_cosine_ops) WHERE vector_dims(embedding) = 1024;
CREATE INDEX IF NOT EXISTS idx_memories_emb_1536 ON memories USING hnsw ((embedding::vector(1536)) vector_cosine_ops) WHERE vector_dims(embedding) = 1536;
CREATE INDEX IF NOT EXISTS idx_memories_emb_3072 ON memories USING hnsw ((embedding::halfvec(3072)) halfvec_cosine_ops) WHERE vector_dims(embedding) = 3072;

-- helpful indexes
CREATE INDEX IF NOT EXISTS idx_messages_conv_order ON messages(conversation_id, order_num);
CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status, created_at);
CREATE INDEX IF NOT EXISTS idx_files_path ON files(project_id, path);
CREATE INDEX IF NOT EXISTS idx_folders_path ON folders(project_id, path);
CREATE INDEX IF NOT EXISTS idx_tasks_lease ON tasks(status, lease_expires_at);

-- per-conversation system prompt and pinned conversations
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS system_prompt text NOT NULL DEFAULT '';
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS pinned boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS idx_conversations_list ON conversations(pinned DESC, updated_at DESC);

-- prompt library
CREATE TABLE IF NOT EXISTS prompts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL,
  content text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- MCP OAuth 2.1: auth mode per server, tokens in the Secrets Vault, pending authorization requests
ALTER TABLE mcp_servers ADD COLUMN IF NOT EXISTS auth_type text NOT NULL DEFAULT 'token';
ALTER TABLE mcp_servers ADD COLUMN IF NOT EXISTS oauth_secret_id uuid;
CREATE TABLE IF NOT EXISTS mcp_oauth_states (
  state text PRIMARY KEY,
  server_id uuid NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  ciphertext text NOT NULL,
  iv text NOT NULL,
  auth_tag text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_mcp_oauth_states_exp ON mcp_oauth_states(expires_at);

-- running chat turns, visible to every server instance (serverless / multi-instance)
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS turn_id uuid;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS turn_heartbeat_at timestamptz;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS turn_stop_requested boolean NOT NULL DEFAULT false;
