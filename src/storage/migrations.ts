import type Database from "better-sqlite3"

/**
 * Schema compatibility contract (docs/DESIGN.md §12):
 *  - user_version tracks the schema position; MIGRATIONS are additive-only
 *    (ADD COLUMN / CREATE TABLE / CREATE INDEX — never DROP or rename).
 *  - A DB newer than this build is REFUSED (SchemaTooNewError) instead of
 *    risking silent corruption by an old binary.
 *  - Every applied migration is recorded in schema_migrations.
 *  - File DBs are backed up before migrating (see openDatabase).
 */
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE memories (
    id            TEXT PRIMARY KEY,
    namespace     TEXT NOT NULL,
    type          TEXT NOT NULL,
    content       TEXT NOT NULL,
    summary       TEXT,
    tags          TEXT NOT NULL DEFAULT '[]',
    metadata      TEXT NOT NULL DEFAULT '{}',
    importance    REAL NOT NULL DEFAULT 0.5,
    pinned        INTEGER NOT NULL DEFAULT 0,
    superseded_by TEXT REFERENCES memories(id),
    source_episode_id TEXT REFERENCES episodes(id),
    content_hash  TEXT NOT NULL,
    access_count  INTEGER NOT NULL DEFAULT 0,
    created_at    INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL,
    last_accessed_at INTEGER
  );
  CREATE INDEX idx_memories_namespace ON memories(namespace, updated_at DESC);
  CREATE INDEX idx_memories_type ON memories(type);
  CREATE INDEX idx_memories_hash ON memories(namespace, content_hash);
  CREATE INDEX idx_memories_pinned ON memories(pinned) WHERE pinned = 1;

  CREATE TABLE episodes (
    id            TEXT PRIMARY KEY,
    namespace     TEXT NOT NULL,
    session_id    TEXT,
    kind          TEXT NOT NULL,
    content       TEXT NOT NULL,
    metadata      TEXT NOT NULL DEFAULT '{}',
    content_hash  TEXT NOT NULL,
    created_at    INTEGER NOT NULL
  );
  CREATE INDEX idx_episodes_namespace ON episodes(namespace, created_at DESC);
  CREATE INDEX idx_episodes_session ON episodes(session_id, created_at);
  CREATE INDEX idx_episodes_hash ON episodes(content_hash);

  CREATE VIRTUAL TABLE memories_fts USING fts5(
    id UNINDEXED, content, summary, tags, tokenize='trigram'
  );
  CREATE VIRTUAL TABLE episodes_fts USING fts5(
    id UNINDEXED, content, tokenize='trigram'
  );
  `,
  // v2: warm-tier compression support for episodes (retention lifecycle)
  `
  ALTER TABLE episodes ADD COLUMN compressed INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE episodes ADD COLUMN digest TEXT;
  CREATE INDEX idx_episodes_compressed ON episodes(compressed, created_at);
  `,
  // v3: runtime performance metrics (latency instrumentation for hooks/search/capture)
  `
  CREATE TABLE metrics (
    id          INTEGER PRIMARY KEY,
    event       TEXT NOT NULL,
    duration_ms INTEGER NOT NULL,
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX idx_metrics_event_time ON metrics(event, created_at);
  `,
  // v4: self-tuning parameter store (docs/SELF-TUNING.md §3-4).
  // Decisions as data: tunable scalars override code defaults here, so a
  // parameter change is a table write, not a release. Generation numbers
  // make every optimizer write auditable and restorable.
  `
  CREATE TABLE params (
    key         TEXT PRIMARY KEY,
    value       REAL NOT NULL,
    generation  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL,
    updated_by  TEXT NOT NULL
  );
  CREATE TABLE param_reports (
    id          TEXT PRIMARY KEY,
    created_at  INTEGER NOT NULL,
    generation  INTEGER NOT NULL,
    objective   TEXT NOT NULL,
    promoted    TEXT NOT NULL,
    bench       TEXT NOT NULL
  );
  CREATE INDEX idx_param_reports_time ON param_reports(created_at);
  `,
  // v5: learned cross-language concept pairs (docs/SELF-TUNING.md §5).
  // Mined from query-log evidence: an expansion-rescued hit that was later
  // marked used/useful corroborates the (original token, added term) pair.
  // A pair activates for expansion after enough corroborations.
  `
  CREATE TABLE learned_pairs (
    source      TEXT NOT NULL,
    target      TEXT NOT NULL,
    evidence    INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL,
    PRIMARY KEY (source, target)
  );
  `,
  // v6: optional hybrid retrieval (docs/EMBEDDING-DESIGN.md). Nullable
  // columns only - existing rows keep working with no vector, and the
  // default (embedding off) never reads or writes them. The model tag
  // travels with the vector: a model change marks the row stale instead
  // of silently comparing incomparable vectors.
  `
  ALTER TABLE memories ADD COLUMN embedding BLOB;
  ALTER TABLE memories ADD COLUMN embedding_model TEXT;
  `,
]

export class SchemaTooNewError extends Error {
  constructor(
    readonly dbVersion: number,
    readonly supportedVersion: number,
  ) {
    super(
      `Database schema v${dbVersion} is newer than this geoplana build supports (v${supportedVersion}). ` +
        `Refusing to open to prevent an old binary from corrupting data. Please upgrade geoplana.`,
    )
    this.name = "SchemaTooNewError"
  }
}

const MIGRATIONS_TABLE = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version      INTEGER PRIMARY KEY,
    applied_at   INTEGER NOT NULL,
    app_version  TEXT
  )`

export interface MigrationInfo {
  from: number
  to: number
  applied: number[]
}

/** Current schema version of a database (without migrating it). */
export function schemaVersion(db: Database.Database): number {
  return db.pragma("user_version", { simple: true }) as number
}

/**
 * Apply pending migrations, newest-last, each in its own transaction.
 * Throws SchemaTooNewError when the DB is ahead of this build.
 */
export function migrate(db: Database.Database, appVersion = "unknown"): MigrationInfo {
  const from = schemaVersion(db)
  if (from > MIGRATIONS.length) {
    throw new SchemaTooNewError(from, MIGRATIONS.length)
  }
  db.exec(MIGRATIONS_TABLE)
  const applied: number[] = []
  for (let i = from; i < MIGRATIONS.length; i++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[i]!)
      db.pragma(`user_version = ${i + 1}`)
      db.prepare(
        `INSERT INTO schema_migrations (version, applied_at, app_version)
         VALUES (?, ?, ?)`,
      ).run(i + 1, Date.now(), appVersion)
    })()
    applied.push(i + 1)
  }
  return { from, to: MIGRATIONS.length, applied }
}
