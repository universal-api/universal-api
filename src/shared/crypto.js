import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

/** @param {string | Buffer} value */
export function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * @param {string | Buffer} key
 * @param {string | Buffer} value
 */
export function hmacSha256(key, value) {
  return createHmac('sha256', key).update(value).digest();
}

/** Constant-time comparison of two strings. */
export function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}

/** @param {number} bytes */
export function randomBase64Url(bytes) {
  return randomBytes(bytes).toString('base64url');
}

const CIPHER_VERSION = 'v1';

/**
 * AES-256-GCM. Webhook secrets must be recoverable to sign, so they are encrypted, not hashed.
 * @param {string} plaintext
 * @param {Buffer} key 32 bytes
 * @returns {string} v1.<iv>.<tag>.<ciphertext>, base64url parts
 */
export function encryptSecret(plaintext, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [CIPHER_VERSION, iv, tag, ciphertext]
    .map((part) => (typeof part === 'string' ? part : part.toString('base64url')))
    .join('.');
}

/**
 * @param {string} blob
 * @param {Buffer} key
 */
export function decryptSecret(blob, key) {
  const [version, iv, tag, ciphertext] = String(blob).split('.');
  if (version !== CIPHER_VERSION || !iv || !tag || ciphertext === undefined) {
    throw new Error('Unsupported encrypted secret format');
  }
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertext, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

/**
 * Canonical JSON: object keys sorted recursively, so equal bodies hash equally.
 * @param {unknown} value
 */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}
