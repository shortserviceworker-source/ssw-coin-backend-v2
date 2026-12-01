const crypto = require('node:crypto');

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP_MS = 30_000;

function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';

  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;

    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }

  if (bits) {
    out += ALPHABET[(value << (5 - bits)) & 31];
  }

  return out;
}

function base32Decode(str) {
  let bits = 0;
  let value = 0;
  const out = [];

  for (const ch of String(str).toUpperCase().replace(/=+$/, '')) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) {
      throw new Error('Invalid base32 secret');
    }

    value = (value << 5) | idx;
    bits += 5;

    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }

  return Buffer.from(out);
}

function generateSecret() {
  return base32Encode(crypto.randomBytes(20));
}

function codeFor(secret, time = Date.now()) {
  const counter = Math.floor(time / STEP_MS);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));

  const h = crypto
    .createHmac('sha1', base32Decode(secret))
    .update(msg)
    .digest();

  const offset = h[h.length - 1] & 15;
  const number = (h.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;

  return String(number).padStart(6, '0');
}

// Returns the matched 30-second time-step, or null when invalid.
function verifyCodeStep(secret, code, time = Date.now()) {
  const suppliedCode = String(code || '');

  if (!/^\d{6}$/.test(suppliedCode)) {
    return null;
  }

  const currentStep = Math.floor(time / STEP_MS);

  // Accept the previous, current, or next time-step to allow small clock drift.
  for (const step of [currentStep, currentStep - 1, currentStep + 1]) {
    const expected = Buffer.from(codeFor(secret, step * STEP_MS), 'utf8');
    const supplied = Buffer.from(suppliedCode, 'utf8');

    if (
      expected.length === supplied.length &&
      crypto.timingSafeEqual(expected, supplied)
    ) {
      return step;
    }
  }

  return null;
}

function verifyCode(secret, code, time = Date.now()) {
  return verifyCodeStep(secret, code, time) !== null;
}

function encryptionKey() {
  const raw = process.env.ADMIN_2FA_ENCRYPTION_KEY || '';

  if (!/^[a-fA-F0-9]{64}$/.test(raw)) {
    throw new Error(
      'ADMIN_2FA_ENCRYPTION_KEY must be 64 hexadecimal characters'
    );
  }

  return Buffer.from(raw, 'hex');
}

function encryptSecret(secret) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(
    'aes-256-gcm',
    encryptionKey(),
    iv
  );

  const encrypted = Buffer.concat([
    cipher.update(secret, 'utf8'),
    cipher.final()
  ]);

  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
}

function decryptSecret(payload) {
  const data = Buffer.from(payload);

  if (data.length < 29) {
    throw new Error('Invalid encrypted 2FA secret payload');
  }

  const iv = data.subarray(0, 12);
  const tag = data.subarray(12, 28);
  const encrypted = data.subarray(28);

  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    encryptionKey(),
    iv
  );

  decipher.setAuthTag(tag);

  return Buffer.concat([
    decipher.update(encrypted),
    decipher.final()
  ]).toString('utf8');
}

module.exports = {
  generateSecret,
  verifyCode,
  verifyCodeStep,
  encryptSecret,
  decryptSecret
};
