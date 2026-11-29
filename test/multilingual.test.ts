import { describe, expect, it } from "vitest"
import { Geoplana } from "../src/core/geoplana.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"

function makeGeoplana(): Geoplana {
  return new Geoplana(new SqliteStorage(openMemoryDatabase()))
}

function save(p: Geoplana, content: string): void {
  p.memories.save({ namespace: "global", type: "fact", content, importance: 0.5 })
}

describe("multilingual search", () => {
  it("Chinese: long sentence query matches via n-grams", () => {
    const p = makeGeoplana()
    save(p, "日志方案最终确定为结构化输出，理由是检索最方便")
    const hits = p.search.search({ query: "我们日志方案确定了吗", includeEpisodes: false })
    expect(hits.length).toBeGreaterThan(0)
  })

  it("Japanese: no-space script matches via n-grams", () => {
    const p = makeGeoplana()
    save(p, "キャッシュエンジンはValkeyを採用することに決定しました")
    const hits = p.search.search({ query: "ストレージエンジンの決定", includeEpisodes: false })
    expect(hits.length).toBeGreaterThan(0)
  })

  it("Korean: Hangul long query matches", () => {
    const p = makeGeoplana()
    save(p, "캐시는 성능이 좋은 Valkey로 결정했습니다")
    const hits = p.search.search({
      query: "데이터베이스는 어떻게 결정했나요",
      includeEpisodes: false,
    })
    expect(hits.length).toBeGreaterThan(0)
  })

  it("Thai: spaceless script matches", () => {
    const p = makeGeoplana()
    save(p, "เราตัดสินใจใช้ Valkey เพราะติดตั้งง่าย")
    const hits = p.search.search({ query: "เราตัดสินใจอะไรไปแล้ว", includeEpisodes: false })
    expect(hits.length).toBeGreaterThan(0)
  })

  it("English: word terms match, case-insensitive", () => {
    const p = makeGeoplana()
    save(p, "The cache engine was switched to Valkey for local deployment")
    const hits = p.search.search({ query: "cache engine", includeEpisodes: false })
    expect(hits.length).toBeGreaterThan(0)
    const upper = p.search.search({ query: "CACHE", includeEpisodes: false })
    expect(upper.length).toBeGreaterThan(0)
  })

  it("Russian: space-separated Cyrillic terms match", () => {
    const p = makeGeoplana()
    save(p, "Мы выбрали Valkey в качестве основного хранилища данных")
    const hits = p.search.search({ query: "хранилища данных", includeEpisodes: false })
    expect(hits.length).toBeGreaterThan(0)
  })

  it("Arabic: space-separated terms match", () => {
    const p = makeGeoplana()
    save(p, "قررنا استخدام Valkey كقاعدة بيانات مدمجة للمشروع")
    const hits = p.search.search({ query: "قاعدة بيانات", includeEpisodes: false })
    expect(hits.length).toBeGreaterThan(0)
  })

  it("mixed language content and query", () => {
    const p = makeGeoplana()
    save(p, "性能测试显示本地缓存的 p99 latency 低于 5ms")
    const hits = p.search.search({ query: "latency 性能", includeEpisodes: false })
    expect(hits.length).toBeGreaterThan(0)
  })

  it("short CJK term (2 chars) falls back to substring LIKE", () => {
    const p = makeGeoplana()
    save(p, "用户偏好使用深色主题的编辑器界面")
    const hits = p.search.search({ query: "深色", includeEpisodes: false })
    expect(hits.length).toBeGreaterThan(0)
  })
})
