export { type Config, geoplanaHome, loadConfig } from "./config.js"
export type { BenchReport } from "./core/bench.js"
export { runBench } from "./core/bench.js"
export { BILINGUAL_DATASET } from "./core/bench-bilingual.js"
export type { BilingualBenchReport } from "./core/bench-bilingual-run.js"
export { runBilingualBench } from "./core/bench-bilingual-run.js"
export { BENCH_DATASET } from "./core/bench-dataset.js"
export { CaptureService } from "./core/capture-service.js"
export { ContextService } from "./core/context-service.js"
export type { ScanFinding, ScanIssue, ScanReport } from "./core/doctor-scan.js"
export { scanMemories } from "./core/doctor-scan.js"
export { isExpired, validUntilOf } from "./core/expiry.js"
export {
  isStatusReportProposal,
  pickApprovableProposal,
} from "./core/extractors.js"
export { Geoplana } from "./core/geoplana.js"
export { MemoryService } from "./core/memory-service.js"
export { aggregateMetrics } from "./core/metrics.js"
export type { MigrateReport } from "./core/migrate-service.js"
export { MigrateService } from "./core/migrate-service.js"
export type { OptimizeReport } from "./core/optimize-service.js"
export { OptimizeService } from "./core/optimize-service.js"
export { defaultParams, nonDefaultParams, PARAM_SPEC, resolveParams } from "./core/params.js"
export { sharingBlock } from "./core/promotion.js"
export {
  applyRecallPolicy,
  buildContextualQuery,
  creditOf,
  evaluateImplicitCredit,
  hasAbsoluteEvidence,
  isCreditCooling,
  isCreditExempt,
  looksUsed,
  needsContextualQuery,
  type RecallCredit,
  recordRecallInjections,
  type UmpContextMeta,
  umpContextOf,
} from "./core/recall-policy.js"
export {
  normalizeProjectDir,
  projectNamespace,
  projectSlug,
  recallNamespaces,
  type Scope,
  scopeForType,
} from "./core/scope.js"
export { SearchService } from "./core/search-service.js"
export {
  cleanStatement,
  isDurableStatement,
  isFragmentary,
  statementIssue,
} from "./core/statement.js"
export { neutralizeProtocolTags } from "./core/text.js"
export {
  CURRENT_UMP_VERSION,
  hasUnresolvedPronoun,
  type UmpCapabilities,
  type UmpConsolidateInput,
  type UmpConsolidatePacket,
  UmpEnvelopeSchema,
  type UmpKind,
  UmpOpMcpSchema,
  type UmpOpResult,
  UmpOpSchema,
  type UmpOpStatus,
  type UmpReceipt,
  UmpRecordInputSchema,
  UmpService,
} from "./core/ump-service.js"
export { createEmbeddingProvider } from "./embedding/index.js"
export { OllamaEmbeddingProvider } from "./embedding/ollama.js"
export type { EmbeddingProvider } from "./embedding/provider.js"
export { openDatabase, openMemoryDatabase } from "./storage/database.js"
export { createMemoryStorage, createStorage } from "./storage/index.js"
export { SqliteStorage } from "./storage/sqlite-storage.js"
export type { Storage } from "./storage/storage.js"
export * from "./types.js"
