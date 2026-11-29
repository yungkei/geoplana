import { join } from "node:path"
import { geoplanaHome } from "../config.js"
import { APP_VERSION } from "../version.js"
import { openDatabase, openMemoryDatabase } from "./database.js"
import { SqliteStorage } from "./sqlite-storage.js"
import type { Storage } from "./storage.js"

/**
 * Storage factory — the ONLY place that picks the storage engine.
 * To swap engines later, add a new Storage implementation and branch here
 * (e.g. on config or a GEOPLANA_STORAGE env var); no core code changes.
 */
export function createStorage(dbPath: string): Storage {
  return new SqliteStorage(
    openDatabase(dbPath, {
      backupDir: join(geoplanaHome(), "backups"),
      appVersion: APP_VERSION,
    }),
  )
}

/** In-memory storage for tests. */
export function createMemoryStorage(): Storage {
  return new SqliteStorage(openMemoryDatabase())
}

export type { Storage } from "./storage.js"
