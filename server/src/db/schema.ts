import {
  pgTable,
  uuid,
  text,
  timestamp,
  jsonb,
  integer,
  bigint,
  numeric,
  boolean,
  varchar,
  uniqueIndex,
  index,
  primaryKey,
  customType,
  real,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

/**
 * pgvector support: an *untyped* `vector` column so any embedding dimension can
 * be stored. Search uses partial expression indexes per dimension, e.g.
 * `USING hnsw ((embedding::vector(1024)) vector_cosine_ops) WHERE vector_dims(embedding) = 1024`
 * (see drizzle/0001_schema.sql and lib/vector.ts).
 */
const vectorAny = customType<{ data: number[] | null; driverData: string | null }>({
  dataType() {
    return 'vector';
  },
  toDriver(value) {
    return value && value.length ? `[${value.join(',')}]` : null;
  },
  fromDriver(value) {
    if (!value) return null;
    return value
      .replace(/^\[/, '')
      .replace(/\]$/, '')
      .split(',')
      .filter(Boolean)
      .map(Number);
  },
});

export const vectorCol = vectorAny;

// ── owners (single-user) ──────────────────────────────────────────────────────
export const owners = pgTable('owners', {
  id: uuid('id').defaultRandom().primaryKey(),
  passwordHash: text('password_hash').notNull(),
  salt: text('salt').notNull(),
  /** Bumped on password change / "log out everywhere"; embedded in session tokens. */
  sessionVersion: integer('session_version').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// ── settings (UI-configured, non-secret) ──────────────────────────────────────
export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// ── secrets vault (AES-256-GCM encrypted) ─────────────────────────────────────
export const secrets = pgTable('secrets', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: text('name').notNull().unique(),
  kind: text('kind').notNull().default('generic'),
  ciphertext: text('ciphertext').notNull(),
  iv: text('iv').notNull(),
  authTag: text('auth_tag').notNull(),
  allowedDomains: text('allowed_domains').array().notNull().default(sql`'{}'`),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// ── projects ─────────────────────────────────────────────────────────────────
export const projects = pgTable('projects', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: text('name').notNull(),
  instructions: text('instructions').notNull().default(''),
  defaultModel: text('default_model'),
  permissionMode: text('permission_mode').notNull().default('smart'), // readonly | smart | root
  archived: boolean('archived').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// ── conversations ────────────────────────────────────────────────────────────
export const conversations = pgTable('conversations', {
  id: uuid('id').defaultRandom().primaryKey(),
  projectId: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),
  title: text('title').notNull().default('New chat'),
  summary: text('summary'),
  compressedBefore: integer('compressed_before').notNull().default(0),
  /** this conversation's own system prompt, applied after project/agent instructions */
  systemPrompt: text('system_prompt').notNull().default(''),
  /** pinned conversations are listed first */
  pinned: boolean('pinned').notNull().default(false),
  /**
   * The turn in progress, kept in the database so every server instance (each
   * serverless isolate/function) can tell whether it is still running and ask
   * it to stop. Alive while turnHeartbeatAt is recent; cleared when it ends.
   */
  turnId: uuid('turn_id'),
  turnHeartbeatAt: timestamp('turn_heartbeat_at', { withTimezone: true }),
  turnStopRequested: boolean('turn_stop_requested').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// ── messages (branchable via parent_id) ───────────────────────────────────────
export const messages = pgTable(
  'messages',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    parentId: uuid('parent_id'),
    role: text('role').notNull(), // user | assistant | system | tool
    content: text('content').notNull().default(''),
    reasoning: text('reasoning'),
    toolCallId: text('tool_call_id'),
    toolName: text('tool_name'),
    toolCalls: jsonb('tool_calls'),
    /** files attached to a user message: [{ fileId, name, mime, size, path }] */
    attachments: jsonb('attachments'),
    /** assistant messages: { promptTokens, completionTokens, costUsd } of the model call that produced it (costUsd null when the model has no price) */
    usage: jsonb('usage'),
    orderNum: integer('order_num').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_messages_conv').on(t.conversationId),
    index('idx_messages_parent').on(t.parentId),
  ],
);

// ── files (object storage metadata + versions) ───────────────────────────────
export const files = pgTable(
  'files',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),
    name: text('name').notNull(),
    path: text('path').notNull().default(''),
    key: text('key').notNull(),
    bucket: text('bucket').notNull(),
    size: bigint('size', { mode: 'number' }).notNull().default(0),
    mime: text('mime').notNull().default('application/octet-stream'),
    hash: text('hash'),
    version: integer('version').notNull().default(1),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_files_project').on(t.projectId)],
);

export const fileVersions = pgTable(
  'file_versions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    fileId: uuid('file_id')
      .notNull()
      .references(() => files.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    key: text('key').notNull(),
    size: bigint('size', { mode: 'number' }).notNull().default(0),
    hash: text('hash'),
    mime: text('mime').notNull().default('application/octet-stream'),
    operation: text('operation').notNull(), // create | overwrite | delete
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('idx_file_versions_uniq').on(t.fileId, t.version)],
);

// ── knowledge bases & chunks (RAG) ────────────────────────────────────────────
export const knowledgeBases = pgTable('knowledge_bases', {
  id: uuid('id').defaultRandom().primaryKey(),
  projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  embeddingDim: integer('embedding_dim').notNull().default(1536),
  reranker: jsonb('reranker'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const knowledgeChunks = pgTable(
  'knowledge_chunks',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    kbId: uuid('kb_id')
      .notNull()
      .references(() => knowledgeBases.id, { onDelete: 'cascade' }),
    sourceName: text('source_name').notNull(),
    chunkIndex: integer('chunk_index').notNull().default(0),
    content: text('content').notNull(),
    searchText: text('search_text').notNull().default(''),
    embedding: vectorAny('embedding'),
    tokens: integer('tokens').notNull().default(0),
    meta: jsonb('meta'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_chunks_kb').on(t.kbId),
    index('idx_chunks_search').using('gin', sql`to_tsvector('simple', ${t.searchText})`),
  ],
);

// ── memory (three scopes) ─────────────────────────────────────────────────────
export const memories = pgTable(
  'memories',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    scope: text('scope').notNull(), // global | project | conversation
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    conversationId: uuid('conversation_id').references(() => conversations.id, { onDelete: 'cascade' }),
    content: text('content').notNull(),
    embedding: vectorAny('embedding'),
    lastRecalledAt: timestamp('last_recalled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_memories_scope').on(t.scope),
    index('idx_memories_src').on(t.projectId, t.conversationId),
  ],
);

// ── skills (SKILL.md format) ──────────────────────────────────────────────────
export const skills = pgTable('skills', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: text('name').notNull().unique(),
  description: text('description').notNull().default(''),
  basePath: text('base_path').notNull(),
  skillMd: text('skill_md').notNull().default(''),
  files: jsonb('files').notNull().default(sql`'{}'::jsonb`),
  /** agents allowed to use this skill; empty = every agent and the default assistant */
  agentIds: text('agent_ids').array().notNull().default(sql`'{}'::text[]`),
  /** models allowed to use this skill; empty = any model */
  models: text('models').array().notNull().default(sql`'{}'::text[]`),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// ── MCP servers ───────────────────────────────────────────────────────────────
export const mcpServers = pgTable('mcp_servers', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: text('name').notNull(),
  transport: text('transport').notNull().default('http'), // http | sse
  url: text('url').notNull(),
  headersSecretId: uuid('headers_secret_id'),
  /** 'token' = static header token (headersSecretId) | 'oauth' = OAuth 2.1 (tokens in oauthSecretId) */
  authType: text('auth_type').notNull().default('token'),
  /** vault secret (kind 'mcp-oauth') holding the OAuth client and tokens as encrypted JSON */
  oauthSecretId: uuid('oauth_secret_id'),
  enabled: boolean('enabled').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/** OAuth authorization requests in flight (state → PKCE verifier etc., encrypted); single use, short-lived. */
export const mcpOauthStates = pgTable(
  'mcp_oauth_states',
  {
    state: text('state').primaryKey(),
    serverId: uuid('server_id')
      .notNull()
      .references(() => mcpServers.id, { onDelete: 'cascade' }),
    ciphertext: text('ciphertext').notNull(),
    iv: text('iv').notNull(),
    authTag: text('auth_tag').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_mcp_oauth_states_exp').on(t.expiresAt)],
);

// ── prompt library ────────────────────────────────────────────────────────────
export const prompts = pgTable('prompts', {
  id: uuid('id').defaultRandom().primaryKey(),
  title: text('title').notNull(),
  content: text('content').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// ── console: agents ──────────────────────────────────────────────────────────
export const agents = pgTable('agents', {
  id: uuid('id').defaultRandom().primaryKey(),
  projectId: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),
  name: text('name').notNull(),
  instructions: text('instructions').notNull().default(''),
  model: text('model'),
  permissionMode: text('permission_mode').notNull().default('smart'), // readonly | smart | root
  enabled: boolean('enabled').notNull().default(true),
  /** sampling settings sent with every request this agent makes; null = model default */
  temperature: real('temperature'),
  topP: real('top_p'),
  maxTokens: integer('max_tokens'),
  /** id of the built-in preset this agent was created from, if any */
  preset: text('preset'),
  /** tools this agent may use; empty = every tool */
  tools: text('tools').array().notNull().default(sql`'{}'::text[]`),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// ── console: tasks (dispatch with deps/priority/concurrency) ─────────────────
export const tasks = pgTable(
  'tasks',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    agentId: uuid('agent_id').references(() => agents.id, { onDelete: 'set null' }),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),
    status: text('status').notNull().default('pending'), // pending|running|done|failed|blocked
    priority: integer('priority').notNull().default(0),
    concurrencyGroup: text('concurrency_group'),
    dependsOn: text('depends_on').array().notNull().default(sql`'{}'`),
    payload: jsonb('payload').notNull().default(sql`'{}'::jsonb`),
    attempts: integer('attempts').notNull().default(0),
    leaseToken: text('lease_token'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    result: jsonb('result'),
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    index('idx_tasks_status').on(t.status, t.priority),
    index('idx_tasks_agent').on(t.agentId),
  ],
);

// ── console: group chats ─────────────────────────────────────────────────────
export const groupChats = pgTable('group_chats', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: text('name').notNull(),
  mode: text('mode').notNull().default('round_robin'), // round_robin | moderator
  agentIds: text('agent_ids').array().notNull().default(sql`'{}'`),
  moderatedBy: uuid('moderated_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const groupChatMessages = pgTable(
  'group_chat_messages',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    chatId: uuid('chat_id')
      .notNull()
      .references(() => groupChats.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id'),
    authorKind: text('author_kind').notNull(), // agent | system | user
    content: text('content').notNull(),
    mentionAgentIds: text('mention_agent_ids').array().notNull().default(sql`'{}'`),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_chat_msgs').on(t.chatId)],
);

// ── approvals inbox ───────────────────────────────────────────────────────────
export const approvals = pgTable('approvals', {
  id: uuid('id').defaultRandom().primaryKey(),
  agentId: uuid('agent_id'),
  projectId: uuid('project_id'),
  conversationId: uuid('conversation_id'),
  kind: text('kind').notNull().default('tool'), // tool | question
  tool: text('tool').notNull(),
  input: jsonb('input').notNull(),
  status: text('status').notNull().default('pending'), // pending|approved|denied|expired
  answer: text('answer'),
  decisionToken: text('decision_token'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
});

// ── scheduled tasks ───────────────────────────────────────────────────────────
export const schedules = pgTable(
  'schedules',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    name: text('name').notNull(),
    kind: text('kind').notNull(), // once | interval | daily | weekly | cron
    tz: text('tz').notNull().default('UTC'),
    cronExpr: text('cron_expr'),
    intervalMinutes: integer('interval_minutes'),
    hour: integer('hour'),
    minute: integer('minute').notNull().default(0),
    weekday: integer('weekday'),
    atTime: timestamp('at_time', { withTimezone: true }),
    payload: jsonb('payload').notNull().default(sql`'{}'::jsonb`),
    nextRunAt: timestamp('next_run_at', { withTimezone: true }),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_schedules_next').on(t.nextRunAt)],
);

// ── job runs (lease-based, prevents double runs) ─────────────────────────────
export const jobRuns = pgTable(
  'job_runs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    scheduleId: uuid('schedule_id').references(() => schedules.id, { onDelete: 'cascade' }),
    scheduledFor: timestamp('scheduled_for', { withTimezone: true }).notNull(),
    leaseToken: text('lease_token'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    status: text('status').notNull().default('running'),
    startedAt: timestamp('started_at', { withTimezone: true }).defaultNow().notNull(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('idx_job_runs_uniq').on(t.scheduleId, t.scheduledFor)],
);

// ── usage & spend caps ────────────────────────────────────────────────────────
export const usageEvents = pgTable(
  'usage_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    day: text('day').notNull(), // YYYY-MM-DD (UTC)
    model: text('model'),
    conversationId: uuid('conversation_id'),
    projectId: uuid('project_id'),
    kind: text('kind').notNull().default('chat'),
    promptTokens: integer('prompt_tokens').notNull().default(0),
    completionTokens: integer('completion_tokens').notNull().default(0),
    costUsd: numeric('cost_usd', { precision: 14, scale: 6 }).notNull().default('0'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_usage_day').on(t.day),
    index('idx_usage_conv').on(t.conversationId),
    index('idx_usage_kind').on(t.kind),
  ],
);

export const spendCaps = pgTable('spend_caps', {
  id: uuid('id').defaultRandom().primaryKey(),
  scope: text('scope').notNull().unique(), // daily | monthly
  limitUsd: numeric('limit_usd', { precision: 14, scale: 6 }).notNull(),
  warningPct: integer('warning_pct').notNull().default(80),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// ── folders (project directory tree) ─────────────────────────────────────────
export const folders = pgTable(
  'folders',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    parentId: uuid('parent_id'),
    path: text('path').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_folders_project').on(t.projectId)],
);

// ── backups ───────────────────────────────────────────────────────────────────
export const backups = pgTable('backups', {
  id: uuid('id').defaultRandom().primaryKey(),
  s3Key: text('s3_key').notNull(),
  size: bigint('size', { mode: 'number' }).notNull().default(0),
  status: text('status').notNull().default('created'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// ── auth: login throttling ────────────────────────────────────────────────────
export const authAttempts = pgTable('auth_attempts', {
  key: text('key').primaryKey(), // "ip:<addr>" or "global"
  failures: integer('failures').notNull().default(0),
  windowStart: timestamp('window_start', { withTimezone: true }).defaultNow().notNull(),
  lockedUntil: timestamp('locked_until', { withTimezone: true }),
});

// ── API tokens (Bearer auth for MCP/A2A/automation clients) ──────────────────
export const apiTokens = pgTable('api_tokens', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: text('name').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  prefix: text('prefix').notNull(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export type Project = typeof projects.$inferSelect;
export type Message = typeof messages.$inferSelect;
export type Conversation = typeof conversations.$inferSelect;
export type FileRow = typeof files.$inferSelect;
export type Secret = typeof secrets.$inferSelect;
export type Schedule = typeof schedules.$inferSelect;
export type Agent = typeof agents.$inferSelect;
export type KnowledgeChunk = typeof knowledgeChunks.$inferSelect;
