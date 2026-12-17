import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const ivBytes = 12;
const tagBytes = 16;

function decode(value, length) {
  if (typeof value !== 'string' || !value) throw new Error('Invalid stored value.');
  const bytes = Buffer.from(value, 'base64url');
  if ((length && bytes.length !== length) || bytes.toString('base64url') !== value) {
    throw new Error('Invalid stored value.');
  }
  return bytes;
}

export function encryptStoredValue(value, secret) {
  const key = createHash('sha256').update(String(secret)).digest();
  const iv = randomBytes(ivBytes);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: tagBytes });
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return JSON.stringify({
    v: 1,
    iv: iv.toString('base64url'),
    tag: cipher.getAuthTag().toString('base64url'),
    data: ciphertext.toString('base64url')
  });
}

export function decryptStoredValue(payload, secret) {
  try {
    const envelope = JSON.parse(payload);
    if (envelope?.v !== 1) throw new Error('Invalid stored value.');
    const key = createHash('sha256').update(String(secret)).digest();
    const decipher = createDecipheriv('aes-256-gcm', key, decode(envelope.iv, ivBytes), { authTagLength: tagBytes });
    decipher.setAuthTag(decode(envelope.tag, tagBytes));
    const data = Buffer.concat([decipher.update(decode(envelope.data)), decipher.final()]);
    return JSON.parse(data.toString('utf8'));
  } catch {
    // A corrupt or expired-key session must not break other sessions or expose Redis data.
    return null;
  }
}
