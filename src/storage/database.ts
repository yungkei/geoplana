import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs"
import { join } from "node:path"
import Database from "better-sqlite3"
import { MIGRATIONS, migrate, schemaVersion } from "./migrations.js"

export interface OpenOptions {
  /** directory for the automatic pre-migration DB backup (file DBs only) */
  backupDir?: string
  /** recorded into schema_migrations */
  appVersion?: string
}

export function openDatabase(path: string, opts: OpenOptions = {}): Database.Database {
  const db = new Database(path)
  db.pragma("journal_mode = WAL")
  db.pragma("foreign_keys = ON")
  db.pragma("busy_timeout = 3000")

  // back up the file before any migration touches it
  const version = schemaVersion(db)
  if (
    version < MIGRATIONS.length &&
    opts.backupDir &&
    path !== ":memory:" &&
    existsSync(path) &&
    statSync(path).size > 0
  ) {
    mkdirSync(opts.backupDir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, "-")
    copyFileSync(path, join(opts.backupDir, `pre-migrate-v${version}-${stamp}.db`))
  }

  migrate(db, opts.appVersion)
  return db
}

/** In-memory database for tests. */
export function openMemoryDatabase(appVersion = "test"): Database.Database {
  const db = new Database(":memory:")
  db.pragma("journal_mode = WAL")
  db.pragma("foreign_keys = ON")
  migrate(db, appVersion)
  return db
}
