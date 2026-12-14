// Neutral stub: the public package has no legacy installs to migrate. Replaces src/legacy_compat.js in the export.
export const warnDeprecated = () => undefined;
export const normalizeConflictMode = (mode) => mode;
export const normalizeAgentName = (agent) => agent;
export const normalizeRoutePath = (path) => path;
export const clientIdentity = (claims) => (typeof claims.client === 'string' ? { name: claims.client, prefix: 'client' } : null);
export const assertNotBusinessDomain = () => undefined;
export const migrateLegacyTables = () => undefined;
export const normalizeCliCommand = (command) => command;
export const PRIVATE_BUILD = false;
export const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:8788';
export const acceptLegacyShortKey = () => false;
export const rollbackLegacyDatabase = null;
