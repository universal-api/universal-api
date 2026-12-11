// Fresh values for the three required secrets.
//   node scripts/generate-secrets.js              print them
//   node scripts/generate-secrets.js --fill .env  fill the empty ones in place (never overwrites)
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const fresh = {
  APP_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  OFFER_SIGNING_KEY: randomBytes(48).toString('base64url'),
  JWT_SECRET: randomBytes(48).toString('base64url'),
};

const [flag, file] = process.argv.slice(2);
if (flag === '--fill') {
  if (!file) {
    console.error('usage: node scripts/generate-secrets.js --fill <env file>');
    process.exit(2);
  }
  let text = readFileSync(file, 'utf8');
  const filled = [];
  for (const [name, value] of Object.entries(fresh)) {
    const empty = new RegExp(`^${name}=[ \\t]*$`, 'm');
    if (empty.test(text)) {
      text = text.replace(empty, `${name}=${value}`);
      filled.push(name);
    } else if (!new RegExp(`^${name}=`, 'm').test(text)) {
      text = `${text.replace(/\n?$/, '\n')}${name}=${value}\n`;
      filled.push(name);
    }
  }
  writeFileSync(file, text);
  console.log(
    filled.length ? `filled ${filled.join(', ')} in ${file}` : `${file} already has all secrets`,
  );
} else {
  process.stdout.write(
    `${Object.entries(fresh)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n')}\n`,
  );
}
