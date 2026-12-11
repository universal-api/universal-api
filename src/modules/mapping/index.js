/**
 * mapping: channel managers, connections (hotel ↔ CM) and CM code ↔ internal id.
 * Owns providers, connections, external_refs.
 */
export {
  createProvider,
  listProviders,
  findProvider,
  getProvider,
  findProviderByCode,
  getProviderWebhookTarget,
  listProviderAckTimeouts,
} from './providers.js';

export {
  ENTITY,
  resolveConnection,
  upsertProperty,
  disconnectProperty,
  getPropertySyncStatus,
  replaceRoomTypes,
  replaceRatePlans,
  mapCodes,
  codesForBooking,
  findActiveConnection,
  getConnection,
  listConnectionIdsOfProvider,
  recordConnectionSync,
  connectionsByProperty,
  getConnectionDetails,
} from './connections.js';
export { connectionHealthAlerts, checkConnectionHealth } from './health.js';
