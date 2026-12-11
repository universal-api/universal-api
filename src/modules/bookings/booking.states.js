/**
 * Booking states and the only transitions allowed between them.
 *
 *   pending ──ack create confirmed──> confirmed ──partner cancel──> cancel_pending
 *      │                                  ^                              │
 *      └─ack create rejected─> rejected   └──ack cancel rejected─────────┤
 *                                                                        └─ack cancel confirmed─> cancelled
 */
import { invalidState } from '../../shared/errors.js';

export const STATUS = Object.freeze({
  pending: 'pending',
  confirmed: 'confirmed',
  rejected: 'rejected',
  cancelPending: 'cancel_pending',
  cancelled: 'cancelled',
});

export const TRANSITIONS = Object.freeze({
  pending: ['confirmed', 'rejected'],
  confirmed: ['cancel_pending'],
  cancel_pending: ['cancelled', 'confirmed'],
  rejected: [],
  cancelled: [],
});

/** Statuses waiting for the channel manager's ack. */
export const AWAITING_ACK = Object.freeze([STATUS.pending, STATUS.cancelPending]);

export function canTransition(from, to) {
  return TRANSITIONS[from]?.includes(to) ?? false;
}

/** @throws {import('../../shared/errors.js').AppError} 409 invalid_state */
export function assertTransition(from, to) {
  if (!canTransition(from, to)) {
    throw invalidState(`A ${from} booking cannot become ${to}`, { status: from });
  }
}
