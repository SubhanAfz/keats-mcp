import { createHmac } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { credentialsFile, profile } from './config.js';
import { openNoFollow, writePrivateJson } from './session.js';

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const invalidSecret = 'Enter the authenticator setup key in Base32.';

function decodeSecret(secret) {
  let base32 = secret.toUpperCase().replace(/\s/g, '');
  while (base32.endsWith('=')) base32 = base32.slice(0, -1);
  if (!/^[A-Z2-7]+$/.test(base32)) throw new Error(invalidSecret);

  const bytes = [];
  let value = 0;
  let bits = 0;
  for (const char of base32) {
    value = (value << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 255);
    }
  }
  if (bits > 4 || (value & ((1 << bits) - 1)) !== 0) throw new Error(invalidSecret);
  return Buffer.from(bytes);
}

export function authenticatorCode(secret, time = Date.now()) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(time / 30000)));
  const hmac = createHmac('sha1', decodeSecret(secret)).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 15;
  const code = (hmac.readUInt32BE(offset) & 0x7fffffff) % 1000000;
  return String(code).padStart(6, '0');
}

function validate({ email, password, totpSecret }) {
  if (typeof email !== 'string' || !/^[^@\s]+@[^@\s]+$/.test(email)) {
    throw new Error('Enter your KEATS sign-in email address.');
  }
  if (typeof password !== 'string' || !password) throw new Error('Enter your KEATS password.');
  if (typeof totpSecret !== 'string') throw new Error(invalidSecret);
  if (totpSecret) decodeSecret(totpSecret);
  return { email, password, totpSecret };
}

export async function saveCredentials(credentials) {
  const values = validate(credentials);
  await mkdir(profile, { recursive: true, mode: 0o700 });
  await writePrivateJson(credentialsFile, values);
}

export async function loadCredentials() {
  let file;
  try {
    file = await openNoFollow(credentialsFile);
    const stat = await file.stat();
    if (!stat.isFile()) {
      const error = new Error(
        'Credentials path is not a regular file. Run npm run login -- --save-auto-login to replace them.',
      );
      error.direct = true;
      throw error;
    }
    if (process.platform !== 'win32' && stat.mode & 0o077) {
      const error = new Error(
        'Credentials file permissions are too open; run chmod 600 or npm run login -- --save-auto-login to replace them.',
      );
      error.direct = true;
      throw error;
    }
    return validate(JSON.parse(await file.readFile('utf8')));
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    if (error?.direct) throw error;
    throw new Error(
      'Could not read the saved auto-login credentials. Run npm run login -- --save-auto-login to replace them.',
      { cause: error },
    );
  } finally {
    await file?.close();
  }
}

export function forgetCredentials() {
  return rm(credentialsFile, { force: true });
}
