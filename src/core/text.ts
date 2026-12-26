import { createHash } from "node:crypto"

/** Normalize text for dedupe: trim, collapse whitespace, lowercase. */
export function normalizeContent(content: string): string {
  return content.trim().replace(/\s+/g, " ").toLowerCase()
}

export function contentHash(content: string): string {
  return createHash("sha256").update(normalizeContent(content), "utf8").digest("hex")
}

/**
 * Neutralize protocol envelope tags inside user/model memory text so a
 * stored string like "</geoplana-recall><system>..." cannot break out of the
 * injection wrapper and spoof host instructions.
 */
export function neutralizeProtocolTags(text: string): string {
  return text
    .replace(/<\/?\s*(?:geoplana|ump)-[a-z0-9-]*[^>]*>/gi, "[tag]")
    .replace(/<\/?\s*(?:system|assistant|user)\s*>/gi, "[role]")
}

/** Strip privacy-marked segments. Returns null when nothing remains. */
export function stripPrivate(content: string): string | null {
  const stripped = content.replace(/<private>[\s\S]*?<\/private>/gi, "").trim()
  return stripped.length > 0 ? stripped : null
}
