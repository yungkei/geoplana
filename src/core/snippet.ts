/** Query term splitting shared by search + snippet extraction. */
export function splitQueryTerms(query: string): string[] {
  return query
    .split(/[\s,，。、；;：:！!？?()（）[\]{}"']+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
}
