import { createHash } from "node:crypto"

/** Normalize text for dedupe: trim, collapse whitespace, lowercase. */
export function normalizeContent(content: string): string {
  return content.trim().replace(/\s+/g, " ").toLowerCase()
}

export function contentHash(content: string): string {
  return createHash("sha256").update(normalizeContent(content), "utf8").digest("hex")
}

/** Strip privacy-marked segments. Returns null when nothing remains. */
export function stripPrivate(content: string): string | null {
  const stripped = content.replace(/<private>[\s\S]*?<\/private>/gi, "").trim()
  return stripped.length > 0 ? stripped : null
}
