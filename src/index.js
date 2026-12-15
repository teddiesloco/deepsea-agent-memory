// DeepSea Memory library entry point.
export { DeepseaMemoryEngine, createEngine, DEFAULTS } from './engine.js';
export { ERROR_CODES, MemoryError, memoryError, plainError, codeOf, statusCode, errorBody } from './errors.js';
export { inspect as inspectContent, SENSITIVE_CATEGORIES, redactSensitiveOutput } from './purity_gate.js';
export { parseTimeWindow, splitWindow } from './time_window.js';
export { reconcileFactCandidate, AUTHORITY } from './features/vault.js';
export { packContext, framingText, stripQueryEnvelope, LIMITS } from './features/recall.js';
export { signEvidenceHandle, verifyEvidenceHandle } from './features/evidence.js';
export { ADMISSION_MODES, DEFAULT_ADMISSION_CONFIG, resolveEffectiveAdmission } from './features/admission.js';
export { encodeCursor, decodeCursor } from './cursor.js';
export { HashingEncoder, HttpEncoderClient } from './encoder.js';
export { startHttpServer, createHttpHandler } from './http_server.js';
export { formatLegacyRecallProjection, dispatchLegacyRoute } from './http_legacy_adapter.js';
export {
  runMcpServer,
  handleMcpMessage,
  handleMcpPayload,
  negotiateProtocolVersion,
  MCP_PROTOCOL_VERSIONS,
  LATEST_MCP_PROTOCOL_VERSION,
} from './mcp_server.js';
export { compressTextHeadroom, compressRecallResult, DEFAULT_HEADROOM_OPTS } from './features/headroom.js';
export { extractCompressionProbes, evaluateCompressionProbes, PROBE_KINDS } from './features/compression_probes.js';
export { AdaptiveVectorIndex, DEFAULT_ANN_THRESHOLD } from './vector_index.js';
export {
  EmbeddingRouter,
  OpenAICompatibleProvider,
  GeminiEmbeddingProvider,
  VoyageEmbeddingProvider,
} from './embedding_router.js';
export {
  SqliteVectorBackend,
  QdrantVectorBackend,
  PgVectorBackend,
  createVectorBackend,
} from './vector_backends.js';
export { extractDocument } from './doc_extractor.js';
export { HttpLlmReflector } from './features/reflect.js';
export { DeepseaClient, createClient } from './sdk.js';
export {
  installAgentIntegration,
  uninstallAgentIntegration,
  generateAgentConfig,
  generateHookKit,
  SUPPORTED_AGENTS,
} from './agent_installer.js';
export {
  runUpgradeBenchmarkSuite,
  formatBenchmarkMarkdown,
  SCENARIO_PACKS,
} from './eval_suite.js';
export { PgSyncAdapter, openPostgresAdapter } from './storage/pg_adapter.js';
export { migrateSqliteToPostgres, computeTableDigest } from './storage/migrate_postgres.js';
export { PG_TABLES, PG_FULL_SCHEMA_SQL, PG_SCHEMA_STATEMENTS } from './storage/pg_ddl.js';
export { translateSqliteToPostgres, redactPgUrl } from './storage/pg_dialect.js';
