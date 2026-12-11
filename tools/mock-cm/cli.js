#!/usr/bin/env node
/**
 * Mock CM command line. Talks to the control API (MOCK_CM_URL, default http://localhost:4001).
 *
 *   node cli.js state
 *   node cli.js sync [PROPERTY_CODE...]
 *   node cli.js load PROPERTY_CODE [DAYS]
 *   node cli.js update PROPERTY_CODE ROOM_TYPE DATE_FROM [DATE_TO] [--count N]
 *                      [--rate-plan CODE --price ADULTS=AMOUNT ...] [--closed true|false]
 *                      [--min-stay N] [--max-stay N|null]
 *   node cli.js chaos duplicate|out_of_order|unknown_code|burst [PROPERTY_CODE]
 *   node cli.js bookings                 (received booking events and acks)
 *   node cli.js mode auto|manual|reject|slow|down   (how the next bookings are answered)
 *   node cli.js ack BOOKING_ID confirm|reject [REASON]
 */
const base = process.env.MOCK_CM_URL ?? 'http://localhost:4001';

async function call(method, path, body) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await response.json();
  console.log(JSON.stringify(json, null, 2));
  if (!response.ok) process.exitCode = 1;
}

function flags(args) {
  const result = { positional: [], prices: [] };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith('--')) {
      result.positional.push(arg);
      continue;
    }
    const value = args[(i += 1)];
    if (arg === '--price') {
      const [adults, amount] = value.split('=');
      result.prices.push({ adults: Number(adults), amount });
    } else {
      result[arg.slice(2)] = value;
    }
  }
  return result;
}

const parseNullable = (value) => (value === 'null' ? null : Number(value));

const [command, ...args] = process.argv.slice(2);
const options = flags(args);
const [first, second, third, fourth] = options.positional;

switch (command) {
  case 'state':
    await call('GET', '/state');
    break;
  case 'sync':
    await call(
      'POST',
      '/control/sync',
      options.positional.length ? { propertyCodes: options.positional } : {},
    );
    break;
  case 'load':
    await call('POST', '/control/load', {
      propertyCode: first,
      days: second ? Number(second) : undefined,
    });
    break;
  case 'update': {
    const restrictions = {};
    if (options.closed !== undefined) restrictions.closed = options.closed === 'true';
    if (options['min-stay'] !== undefined)
      restrictions.minStay = parseNullable(options['min-stay']);
    if (options['max-stay'] !== undefined)
      restrictions.maxStay = parseNullable(options['max-stay']);
    await call('POST', '/control/update', {
      propertyCode: first,
      roomTypeCode: second,
      dateFrom: third,
      dateTo: fourth,
      ratePlanCode: options['rate-plan'],
      count: options.count === undefined ? undefined : Number(options.count),
      prices: options.prices.length ? options.prices : undefined,
      restrictions: Object.keys(restrictions).length ? restrictions : undefined,
    });
    break;
  }
  case 'chaos':
    await call('POST', '/control/chaos', { mode: first, propertyCode: second });
    break;
  case 'bookings':
    await call('GET', '/bookings');
    break;
  case 'mode':
    await call('POST', '/control/mode', { mode: first });
    break;
  case 'ack':
    await call('POST', '/control/ack', { bookingId: first, result: second, reason: third });
    break;
  default:
    console.log(
      'usage: node cli.js state|sync|load|update|chaos|bookings|mode|ack ... (see file header)',
    );
    process.exitCode = 2;
}
