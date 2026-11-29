import { createReadStream, existsSync, writeFileSync } from "node:fs"
import { createInterface } from "node:readline"
import { createGunzip, gzipSync } from "node:zlib"
import type { Storage } from "../storage/storage.js"
import type { Episode, Memory } from "../types.js"
import { APP_VERSION } from "../version.js"

const FORMAT = "geoplana-backup"
// pre-rename backups carry the old name; imports accept both
const LEGACY_FORMATS = ["planaria-backup"]
const FORMAT_VERSION = 1

export interface ExportResult {
  path: string
  memories: number
  episodes: number
}

export interface ImportResult {
  memories: number
  episodes: number
  skipped: number
}

/**
 * Export the whole store (or one layer) as versioned JSONL
 * (gzipped when the target path ends with .gz). The header line carries
 * {format, formatVersion} so future importers stay backward compatible.
 */
export async function exportAll(
  storage: Storage,
  path: string,
  layer: "all" | "memories" | "episodes" = "all",
): Promise<ExportResult> {
  const lines: string[] = [
    JSON.stringify({
      format: FORMAT,
      formatVersion: FORMAT_VERSION,
      exportedAt: new Date().toISOString(),
      appVersion: APP_VERSION,
    }),
  ]
  let memoryCount = 0
  let episodeCount = 0

  if (layer !== "episodes") {
    for (const m of storage.listMemories({ includeSuperseded: true, limit: 1_000_000 })) {
      lines.push(JSON.stringify({ layer: "memory", ...m }))
      memoryCount++
    }
  }
  if (layer !== "memories") {
    for (const e of storage.listEpisodes({ limit: 1_000_000 })) {
      // episodes are exported decompressed; reset the flag on import
      lines.push(JSON.stringify({ layer: "episode", ...e }))
      episodeCount++
    }
  }

  const body = `${lines.join("\n")}\n`
  if (path.endsWith(".gz")) {
    writeFileSync(path, gzipSync(Buffer.from(body, "utf8")))
  } else {
    writeFileSync(path, body, "utf8")
  }
  return { path, memories: memoryCount, episodes: episodeCount }
}

/**
 * Import a geoplana export/backup file. Existing ids are skipped
 * (import never overwrites). Returns inserted counts.
 *
 * With `dryRun` nothing is written: the file is still parsed and counted,
 * so the caller can see exactly what an import would change.
 */
export async function importFrom(
  storage: Storage,
  path: string,
  opts: { dryRun?: boolean } = {},
): Promise<ImportResult> {
  if (!existsSync(path)) throw new Error(`file not found: ${path}`)
  const dryRun = opts.dryRun === true
  const source = createReadStream(path)
  const stream = path.endsWith(".gz") ? source.pipe(createGunzip()) : source
  const rl = createInterface({ input: stream, crlfDelay: Infinity })

  let headerChecked = false
  let memories = 0
  let episodes = 0
  let skipped = 0

  for await (const line of rl) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const row = JSON.parse(trimmed) as Record<string, unknown>

    if (!headerChecked) {
      headerChecked = true
      if (row.format === FORMAT || LEGACY_FORMATS.includes(row.format as string)) {
        const version = row.formatVersion as number
        if (version > FORMAT_VERSION) {
          throw new Error(
            `backup formatVersion ${version} is newer than supported ${FORMAT_VERSION}; please upgrade geoplana`,
          )
        }
        continue
      }
      // tolerate headerless files: treat the first line as data
    }

    if (row.layer === "memory") {
      const { layer: _layer, ...memory } = row
      const m = memory as unknown as Memory
      if (storage.getMemory(m.id)) {
        skipped++
      } else {
        if (!dryRun) storage.insertMemory(m)
        memories++
      }
    } else if (row.layer === "episode") {
      const { layer: _layer, ...episode } = row
      const e = { ...(episode as unknown as Episode), compressed: false }
      if (storage.getEpisode(e.id)) {
        skipped++
      } else {
        if (!dryRun) storage.insertEpisode(e)
        episodes++
      }
    }
  }
  return { memories, episodes, skipped }
}
