'use strict';
const { createCipheriv, createDecipheriv, randomBytes, createHmac } = require('node:crypto');
function fail() { throw Object.assign(new Error('SECRET_STORAGE_UNAVAILABLE'), { code: 'SECRET_STORAGE_UNAVAILABLE' }); }
function requireKey(value) {
  if (!Buffer.isBuffer(value) || value.length !== 32) fail();
  return Buffer.from(value);
}
function createSecretBox(key, nonce = randomBytes) {
  const secret = requireKey(key);
  return Object.freeze({
    fingerprint(value) { return createHmac('sha256', secret).update(JSON.stringify(value)).digest('hex'); },
    encrypt(value, aad) {
      const iv = nonce(12);
      if (!Buffer.isBuffer(iv) || iv.length !== 12) fail();
      const cipher = createCipheriv('aes-256-gcm', secret, iv);
      cipher.setAAD(Buffer.from(aad));
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
      return { version: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') };
    },
    decrypt(envelope, aad) {
      try {
        if (!envelope || envelope.version !== 1 || !['iv', 'tag', 'ciphertext'].every(key => typeof envelope[key] === 'string')) fail();
        const decipher = createDecipheriv('aes-256-gcm', secret, Buffer.from(envelope.iv, 'base64'));
        decipher.setAAD(Buffer.from(aad)); decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
        return JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]).toString('utf8'));
      } catch { fail(); }
    },
  });
}
module.exports = { createSecretBox, requireKey };
