import { existsSync, mkdtempSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import Database from "better-sqlite3"
import { describe, expect, it } from "vitest"
import { openDatabase, openMemoryDatabase } from "../src/storage/database.js"
import { MIGRATIONS, migrate, SchemaTooNewError, schemaVersion } from "../src/storage/migrations.js"

describe("schema migrations & forward compatibility", () => {
  it("fresh database gets the latest schema and full migration history", () => {
    const db = openMemoryDatabase()
    expect(schemaVersion(db)).toBe(MIGRATIONS.length)
    const rows = db
      .prepare(`SELECT version FROM schema_migrations ORDER BY version`)
      .all() as Array<{ version: number }>
    expect(rows.map((r) => r.version)).toEqual(MIGRATIONS.map((_, i) => i + 1))
    db.close()
  })

  it("a v1 database (Phase 1) upgrades step-by-step to the latest schema", () => {
    // simulate a DB created by the Phase 1 build (v1 schema only)
    const db = new Database(":memory:")
    db.exec(MIGRATIONS[0]!)
    db.pragma("user_version = 1")
    // v1 data written before the upgrade
    db.prepare(
      `INSERT INTO episodes (id, namespace, session_id, kind, content, metadata, content_hash, created_at)
       VALUES ('e1', 'g', 's1', 'note', 'legacy data', '{}', 'h', 1)`,
    ).run()

    const info = migrate(db, "0.1.0")
    expect(info.applied).toEqual(
      MIGRATIONS.map((_, i) => i + 1).slice(1), // every version after v1
    )
    expect(schemaVersion(db)).toBe(MIGRATIONS.length)

    // v2 columns exist and legacy rows keep working with defaults
    const row = db.prepare(`SELECT * FROM episodes WHERE id = 'e1'`).get() as {
      content: string
      compressed: number
      digest: string | null
    }
    expect(row.content).toBe("legacy data")
    expect(row.compressed).toBe(0)
    expect(row.digest).toBeNull()

    const recorded = db
      .prepare(`SELECT version, app_version AS v FROM schema_migrations`)
      .all() as Array<{ version: number; v: string }>
    expect(recorded).toEqual(
      MIGRATIONS.map((_, i) => i + 1)
        .slice(1)
        .map((version) => ({ version, v: "0.1.0" })),
    )
    db.close()
  })

  it("refuses to open a database from a NEWER geoplana (no silent corruption)", () => {
    const db = openMemoryDatabase()
    db.pragma(`user_version = ${MIGRATIONS.length + 5}`)
    expect(() => migrate(db)).toThrow(SchemaTooNewError)
    expect(() => migrate(db)).toThrow(/upgrade geoplana/)
    db.close()
  })

  it("backs up the database file before migrating it", () => {
    const dir = mkdtempSync(join(tmpdir(), "geoplana-compat-"))
    const dbPath = join(dir, "old.db")
    const backupDir = join(dir, "backups")

    // create a v1-era file DB
    const old = new Database(dbPath)
    old.exec(MIGRATIONS[0]!)
    old.pragma("user_version = 1")
    old
      .prepare(
        `INSERT INTO memories (id, namespace, type, content, tags, metadata, content_hash, created_at, updated_at)
       VALUES ('m1', 'g', 'fact', 'old memory', '[]', '{}', 'h', 1, 1)`,
      )
      .run()
    old.close()

    const db = openDatabase(dbPath, { backupDir, appVersion: "0.1.0" })
    expect(schemaVersion(db)).toBe(MIGRATIONS.length)
    // legacy memory survived the upgrade
    expect(
      (
        db.prepare(`SELECT content FROM memories WHERE id = 'm1'`).get() as {
          content: string
        }
      ).content,
    ).toBe("old memory")

    // backup of the pre-migration file exists and still has the v1 schema
    const backups = readdirSync(backupDir).filter((f) => f.startsWith("pre-migrate-"))
    expect(backups.length).toBe(1)
    const backupDb = new Database(join(backupDir, backups[0]!))
    expect(schemaVersion(backupDb)).toBe(1)
    expect(
      existsSync(join(backupDir, backups[0]!)) &&
        (
          backupDb.prepare(`SELECT content FROM memories WHERE id = 'm1'`).get() as {
            content: string
          }
        ).content === "old memory",
    ).toBe(true)
    backupDb.close()
    db.close()
  })

  it("integrity check passes on a migrated database", () => {
    const db = openMemoryDatabase()
    const result = db.pragma("integrity_check") as Array<{
      integrity_check: string
    }>
    expect(result[0]!.integrity_check).toBe("ok")
    db.close()
  })
})
