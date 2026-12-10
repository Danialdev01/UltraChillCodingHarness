/**
 * The agent core: the execution boundary, the tool registry, and the tools.
 *
 * Kept out of `apps/server` so the boundary in `documentation/architecture.md` §3 is a package
 * edge rather than a convention -- nothing here may reach for the database,
 * the event store, or Fastify.
 */
export * from "./completion.js";
export * from "./context.js";
export * from "./web.js";
export * from "./research.js";
export * from "./documents.js";
export * from "./executor.js";
export * from "./loop.js";
export * from "./run-tool.js";
export * from "./prompt.js";
export * from "./session-log.js";
export * from "./executors/host.js";
export * from "./executors/confine.js";
export * from "./registry.js";
export * from "./tool.js";
export * from "./uploads.js";
export * from "./schema.js";
export * from "./tools/format.js";
export { isBlocked, isLoopbackAddress } from "./net/address.js";
export { BlockedAddressError, decodedBody, publicRequest } from "./net/public-request.js";
export { refuseUnsafe } from "./tools/web.js";
export { KNOWLEDGE_TOOL_NAMES, KNOWLEDGE_READ_TOOLS, KNOWLEDGE_WRITE_TOOLS } from "./tools/knowledge.js";
export { DB_TOOL_NAMES } from "./tools/database.js";
export { CODE_INDEX_TOOL_NAMES } from "./tools/code-index.js";
