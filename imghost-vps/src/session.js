'use strict';

const crypto = require('crypto');
const fs = require('fs');
const logger = require('./logger');

const COOKIE_NAME = 'imgmgmt';
const SESSION_TTL_MINUTES = 30;

/**
 * The session secret is generated once and persisted next to the app so that
 * management sessions survive a restart. It is gitignored and never leaves the
 * server (no database credentials, no secret material in responses).
 */
function loadOrCreateSecret(secretFile) {
  try {
    const existing = fs.readFileSync(secretFile, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch (err) {
    if (err.code !== 'ENOENT') logger.warn(`Could not read session secret: ${err.message}`);
  }

  const secret = crypto.randomBytes(48).toString('hex');
  try {
    fs.writeFileSync(secretFile, secret, { mode: 0o600 });
    logger.info('Generated a new session secret (.session-secret).');
  } catch (err) {
    logger.warn(`Could not persist session secret (${err.message}); sessions end on restart.`);
  }
  return secret;
}

function sign(payload, secret) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const mac = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${mac}`;
}

function verify(token, secret) {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const parts = token.split('.', 3);
  if (parts.length !== 2) return null;
  const [body, mac] = parts;
  if (!body || !mac) return null;

  const expected = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload || typeof payload !== 'object') return null;
    if (!Number.isFinite(payload.exp) || Date.now() >= payload.exp) return null;
    return payload;
  } catch (err) {
    return null;
  }
}

// A restore can reuse a numeric token ID. Bind the session to the actual
// issuance without placing the database's code verifier in a readable cookie.
function tokenBinding(secret, tokenHash) {
  return crypto.createHmac('sha256', secret).update('management-token:' + tokenHash).digest('base64url');
}

function create(secret, { tokenId, tokenHash, ttlSeconds }) {
  if (typeof tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(tokenHash)) throw new Error('Missing management token hash.');
  const lifetimeSeconds = Number.isFinite(ttlSeconds) && ttlSeconds > 0
    ? ttlSeconds
    : SESSION_TTL_MINUTES * 60;
  return sign(
    {
      tid: tokenId,
      binding: tokenBinding(secret, tokenHash),
      iat: Date.now(),
      exp: Date.now() + lifetimeSeconds * 1000
    },
    secret
  );
}

function setCookie(res, value, { secure, maxAgeSeconds }) {
  const lifetimeSeconds = Number.isFinite(maxAgeSeconds) && maxAgeSeconds > 0
    ? maxAgeSeconds
    : SESSION_TTL_MINUTES * 60;
  const parts = [
    `${COOKIE_NAME}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${lifetimeSeconds}`
  ];
  if (secure) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

function clearCookie(res) {
  res.append('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
}

function readCookie(req) {
  const header = req.headers.cookie;
  if (typeof header !== 'string' || !header) return null;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === COOKIE_NAME) {
      try { return decodeURIComponent(part.slice(idx + 1).trim()); }
      catch { return null; } // Malformed client cookies must not become a 500.
    }
  }
  return null;
}

module.exports = { loadOrCreateSecret, create, verify, tokenBinding, setCookie, clearCookie, readCookie, COOKIE_NAME, SESSION_TTL_MINUTES };
