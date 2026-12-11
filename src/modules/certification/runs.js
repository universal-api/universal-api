import { prisma } from '../../shared/db.js';
import { newId } from '../../shared/ids.js';
import { now } from '../../shared/clock.js';
import { notFound } from '../../shared/errors.js';
import {
  createdAtCursor,
  decodeCursor,
  newestFirstAfter,
  parseLimit,
  toPage,
} from '../../shared/pagination.js';
import * as audit from '../audit/index.js';
import * as mapping from '../mapping/index.js';
import { CERTIFICATION_CASES, runStatus, titleOf } from './cases.js';

const WITH_CASES = { cases: { orderBy: { caseCode: 'asc' } } };

function toView(run) {
  return {
    id: run.id,
    providerId: run.providerId,
    environment: run.environment,
    status: run.status,
    startedAt: run.startedAt.toISOString(),
    completedAt: run.completedAt?.toISOString() ?? null,
    cases: run.cases.map((c) => ({
      caseCode: c.caseCode,
      title: titleOf(c.caseCode),
      result: c.result,
      evidence: c.evidence,
      checkedBy: c.checkedBy,
      updatedAt: c.updatedAt.toISOString(),
    })),
  };
}

/**
 * Start a run with all 14 cases pending.
 * @param {{ providerId: string, environment: 'test' | 'live' }} input
 * @param {{ actor: string }} context
 */
export async function startCertification(input, { actor }) {
  await mapping.getProvider(input.providerId);
  const at = now();
  const runId = newId('cert');
  const run = await prisma.$transaction(async (tx) => {
    const created = await tx.certificationRun.create({
      data: {
        id: runId,
        providerId: input.providerId,
        environment: input.environment,
        status: 'in_progress',
        startedAt: at,
        createdBy: actor,
        cases: {
          create: CERTIFICATION_CASES.map((c) => ({
            id: newId('cc'),
            caseCode: c.code,
            result: 'pending',
            updatedAt: at,
          })),
        },
      },
      include: WITH_CASES,
    });
    await audit.recordAudit(tx, {
      actor,
      action: 'certification.start',
      entity: 'certification_run',
      entityId: runId,
      after: { providerId: input.providerId, environment: input.environment },
    });
    return created;
  });
  return toView(run);
}

export async function getCertification(id) {
  const run = await prisma.certificationRun.findUnique({ where: { id }, include: WITH_CASES });
  if (!run) throw notFound('Certification run not found');
  return toView(run);
}

/** @param {{ providerId?: string, limit?: unknown, cursor?: unknown }} query */
export async function listCertifications(query) {
  const limit = parseLimit(query.limit);
  const rows = await prisma.certificationRun.findMany({
    where: {
      ...(query.providerId ? { providerId: query.providerId } : {}),
      ...newestFirstAfter(decodeCursor(query.cursor), 'startedAt'),
    },
    orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
    include: WITH_CASES,
    take: limit + 1,
  });
  const page = toPage(rows, limit, (row) =>
    createdAtCursor({ createdAt: row.startedAt, id: row.id }),
  );
  return { data: page.data.map(toView), nextCursor: page.nextCursor };
}

/**
 * Record one case's result. The run is locked so concurrent updates compute its status from
 * the same set of cases; it completes when no case is pending and reopens if one goes back.
 * @param {string} runId
 * @param {string} caseCode
 * @param {{ result: 'pending' | 'pass' | 'fail', evidence?: string | null }} input
 * @param {{ actor: string }} context
 */
export async function recordCase(runId, caseCode, input, { actor }) {
  const run = await prisma.$transaction(async (tx) => {
    const [locked] = await tx.$queryRaw`
      SELECT id FROM certification_runs WHERE id = ${runId} FOR UPDATE`;
    if (!locked) throw notFound('Certification run not found');
    const before = await tx.certificationCase.findUnique({
      where: { runId_caseCode: { runId, caseCode } },
    });
    if (!before) throw notFound('Certification case not found');
    const at = now();
    await tx.certificationCase.update({
      where: { id: before.id },
      data: {
        result: input.result,
        evidence: input.evidence === undefined ? before.evidence : input.evidence,
        checkedBy: actor,
        updatedAt: at,
      },
    });
    const cases = await tx.certificationCase.findMany({ where: { runId } });
    const status = runStatus(cases);
    const updated = await tx.certificationRun.update({
      where: { id: runId },
      data: { status, completedAt: status === 'in_progress' ? null : at },
      include: WITH_CASES,
    });
    await audit.recordAudit(tx, {
      actor,
      action: 'certification.case',
      entity: 'certification_run',
      entityId: runId,
      before: { caseCode, result: before.result },
      after: { caseCode, result: input.result, runStatus: status },
    });
    return updated;
  });
  return toView(run);
}
