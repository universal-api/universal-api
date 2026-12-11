/**
 * The 14 certification cases a channel manager passes before going live
 * (docs/certification-checklist.md has the steps).
 */
export const CERTIFICATION_CASES = Object.freeze([
  { code: 'C01', title: 'Product sync: hotel, room types, rate plans' },
  { code: 'C02', title: '365-day initial load' },
  { code: 'C03', title: 'Price change on one date' },
  { code: 'C04', title: 'Availability change including 0' },
  { code: 'C05', title: 'Stop-sell a range, then reopen' },
  { code: 'C06', title: 'Min stay, closed to arrival, closed to departure' },
  { code: 'C07', title: 'Same messageId twice' },
  { code: 'C08', title: 'Older message after a newer one' },
  { code: 'C09', title: 'Unknown room type code' },
  { code: 'C10', title: 'New booking webhook' },
  { code: 'C11', title: 'CM cannot accept' },
  { code: 'C12', title: 'Cancellation' },
  { code: 'C13', title: 'Webhook endpoint down' },
  { code: 'C14', title: 'Hotel switched off, then on' },
]);

const TITLES = new Map(CERTIFICATION_CASES.map((c) => [c.code, c.title]));

export const titleOf = (code) => TITLES.get(code);

/**
 * A run is in progress while any case is pending; then passed if every case passed.
 * @param {{ result: string }[]} cases
 * @returns {'in_progress' | 'passed' | 'failed'}
 */
export function runStatus(cases) {
  if (cases.some((c) => c.result === 'pending')) return 'in_progress';
  return cases.every((c) => c.result === 'pass') ? 'passed' : 'failed';
}
