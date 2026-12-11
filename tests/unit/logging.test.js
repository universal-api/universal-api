import { Writable } from 'node:stream';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { REDACT_PATHS } from '../../src/shared/logger.js';

function capture() {
  const lines = [];
  const stream = new Writable({
    write(chunk, _encoding, done) {
      lines.push(JSON.parse(chunk.toString()));
      done();
    },
  });
  const log = pino({ redact: { paths: REDACT_PATHS, censor: '[redacted]' } }, stream);
  return { log, lines };
}

describe('log redaction', () => {
  it('hides credentials, signatures, secrets and passwords', () => {
    const { log, lines } = capture();
    log.info(
      {
        req: {
          headers: {
            authorization: 'Bearer ua_test_abc',
            'x-ua-signature': 't=1,v1=ff',
            'idempotency-key': 'k-1',
            cookie: 'a=b',
            'user-agent': 'curl',
          },
        },
        password: 'hunter2hunter2',
        staff: { email: 'a@b.example', password: 'x', passwordHash: '$argon2id$...' },
        apiKey: 'ua_test_x',
        partner: { apiKey: 'ua_test_y', webhookSecret: 'whsec_1' },
        target: { url: 'https://example.com', secret: 'whsec_2' },
        token: 'jwt',
        session: { token: 'jwt2' },
      },
      'sensitive',
    );
    const [line] = lines;
    const text = JSON.stringify(line);
    for (const leaked of [
      'ua_test_abc',
      't=1,v1=ff',
      'k-1',
      'hunter2',
      '$argon2id',
      'ua_test_x',
      'ua_test_y',
      'whsec_1',
      'whsec_2',
      'jwt',
    ]) {
      expect(text).not.toContain(leaked);
    }
    expect(line.req.headers['user-agent']).toBe('curl');
    expect(line.target.url).toBe('https://example.com');
    expect(line.staff.email).toBe('a@b.example');
  });

  it('hides guest names at every depth used by booking payloads', () => {
    const { log, lines } = capture();
    const rooms = [
      { guestName: 'Nino Beridze', adults: 2 },
      { guestName: 'Giorgi Beridze', adults: 1 },
    ];
    log.info({ guestName: 'Top Level', rooms }, 'a');
    log.info({ booking: { rooms } }, 'b');
    log.info({ payload: { booking: { rooms } } }, 'c');
    const text = JSON.stringify(lines);
    expect(text).not.toContain('Beridze');
    expect(text).not.toContain('Top Level');
    expect(lines[0].rooms[0].adults).toBe(2);
    expect(lines[2].payload.booking.rooms[1].guestName).toBe('[redacted]');
  });
});
