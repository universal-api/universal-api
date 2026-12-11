/**
 * access: API keys, staff users, authentication, scopes and rate limits.
 * Owns api_keys, staff_users.
 */
export {
  API_KEY_PATTERN,
  SCOPES,
  generateApiKey,
  looksLikeApiKey,
  issueApiKey,
  revokeApiKey,
  revokeKeysOfOwner,
  findActiveKey,
} from './keys.js';

export {
  hashPassword,
  ensureStaffUser,
  login,
  verifyStaffToken,
  verifyStaffPassword,
} from './staff.js';

export {
  authenticateApiKey,
  authenticateStaff,
  requireScope,
  requireAdminRole,
  actorOf,
  rateLimitPerPrincipal,
  rateLimitPerIp,
} from './middleware.js';
