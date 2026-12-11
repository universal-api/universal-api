// Prints fresh values for the three required secrets, ready to append to .env.
import { randomBytes } from 'node:crypto';

const line = (name, bytes) => `${name}=${randomBytes(bytes).toString('base64url')}`;
process.stdout.write(
  [
    `APP_ENCRYPTION_KEY=${randomBytes(32).toString('hex')}`,
    line('OFFER_SIGNING_KEY', 48),
    line('JWT_SECRET', 48),
  ].join('\n') + '\n',
);
