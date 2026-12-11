/**
 * The only source of "now" for domain code. Tests replace it with setClock().
 */

const systemClock = () => new Date();
let clock = systemClock;

/** @returns {Date} */
export function now() {
  return new Date(clock().getTime());
}

/** @param {() => Date} fn */
export function setClock(fn) {
  clock = fn;
}

/** @param {Date | string} at */
export function freezeClock(at) {
  const fixed = new Date(at);
  clock = () => fixed;
}

export function resetClock() {
  clock = systemClock;
}
