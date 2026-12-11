import { prisma } from '../../shared/db.js';
import { config } from '../../shared/config.js';
import { now } from '../../shared/clock.js';
import { addDays, fromDbDate, todayIn } from '../../shared/dates.js';
import { logAlert } from '../../shared/logger.js';

/**
 * Connection health, computed from the connections table on read:
 * - connection_short_horizon: ARI ends sooner than HORIZON_MIN_DAYS from today (UTC),
 *   or the CM never sent availability for every room type.
 * - connection_stale: no ARI message for STALE_CONNECTION_HOURS (counted from connection
 *   time when there has never been one).
 * @param {Date} [at]
 */
export async function connectionHealthAlerts(at = now()) {
  const minHorizon = addDays(todayIn('UTC', at), config.horizonMinDays);
  const staleBefore = new Date(at.getTime() - config.staleConnectionHours * 3600_000);
  const rows = await prisma.connection.findMany({
    where: {
      status: 'active',
      OR: [
        { horizonDate: null },
        { horizonDate: { lt: new Date(`${minHorizon}T00:00:00Z`) } },
        { lastMessageAt: { lt: staleBefore } },
        { lastMessageAt: null, connectedAt: { lt: staleBefore } },
      ],
    },
    orderBy: { connectedAt: 'asc' },
    take: 500,
  });

  const alerts = [];
  for (const row of rows) {
    const horizonDate = fromDbDate(row.horizonDate);
    const details = {
      providerId: row.providerId,
      propertyId: row.propertyId,
      propertyCode: row.propertyCode,
      horizonDate,
      lastMessageAt: row.lastMessageAt?.toISOString() ?? null,
    };
    const lastActivity = row.lastMessageAt ?? row.connectedAt;
    if (lastActivity < staleBefore) {
      alerts.push({
        type: 'connection_stale',
        severity: 'critical',
        message: `No ARI from ${row.propertyCode} for over ${config.staleConnectionHours} hours`,
        entity: 'connection',
        entityId: row.id,
        since: lastActivity.toISOString(),
        details,
      });
    }
    if (horizonDate === null || horizonDate < minHorizon) {
      alerts.push({
        type: 'connection_short_horizon',
        severity: 'warning',
        message:
          horizonDate === null
            ? `${row.propertyCode} has no complete availability yet`
            : `${row.propertyCode} has availability only until ${horizonDate}`,
        entity: 'connection',
        entityId: row.id,
        since: (row.lastMessageAt ?? row.connectedAt).toISOString(),
        details: { ...details, minimumHorizonDate: minHorizon },
      });
    }
  }
  return alerts;
}

/** Hourly check: log each alert so log-based alerting picks it up. */
export async function checkConnectionHealth() {
  const alerts = await connectionHealthAlerts();
  for (const alert of alerts) {
    logAlert(alert.type, { connectionId: alert.entityId, ...alert.details }, alert.message);
  }
  return alerts.length;
}
