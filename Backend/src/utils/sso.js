import jwt from 'jsonwebtoken';
import User from '../models/User.model.js';

// X1: una sola sesión para el CRM y la Agenda.
// Cada app sigue con su cookie «jwt» (solo de su propio dominio) y su lista de usuarios. Además,
// al iniciar sesión (o al abrir la app ya logueado) se deja una cookie «sf_sso» para todo
// *.silviafernandezpropiedades.com.ar, firmada por la app que la emitió. Cuando la otra app no
// tiene sesión propia, le pregunta a la emisora si esa cookie es válida (sso-verify), busca al
// mismo usuario por email y le abre la sesión sola. Cerrar sesión en una app cierra las dos:
// «sf_sso» queda en «logout» y la otra app, al verla, cierra la suya.
export const SSO_COOKIE = 'sf_sso';
export const SSO_LOGOUT = 'logout';
const ISSUER = 'crm';
const SSO_DOMAIN = process.env.SSO_COOKIE_DOMAIN || '.silviafernandezpropiedades.com.ar';
const PEER_VERIFY_URL = process.env.SSO_PEER_VERIFY_URL || 'https://apiagenda.silviafernandezpropiedades.com.ar/api/sessions/sso-verify';
const MAX_AGE = 30 * 24 * 60 * 60 * 1000;

function isHttps(req) {
  return req.secure || req.headers['x-forwarded-proto'] === 'https';
}

function ssoCookieOptions(req) {
  const secure = isHttps(req);
  const fromSite = /silviafernandezpropiedades\.com\.ar/i.test(req.headers.origin || req.headers.referer || req.headers.host || '');
  return { httpOnly: true, secure, sameSite: 'lax', path: '/', ...(fromSite ? { domain: SSO_DOMAIN } : {}) };
}

export function setSsoCookie(req, res, user) {
  if (!user?.email) return;
  const token = jwt.sign({ email: String(user.email).toLowerCase(), name: user.name, iss: ISSUER }, process.env.SECRET_JWT, { expiresIn: '30d' });
  res.cookie(SSO_COOKIE, token, { ...ssoCookieOptions(req), maxAge: MAX_AGE });
}

// Marca de «sesión cerrada» para las dos apps (se pisa con el próximo login)
export function setSsoLoggedOut(req, res) {
  res.cookie(SSO_COOKIE, SSO_LOGOUT, { ...ssoCookieOptions(req), maxAge: MAX_AGE });
}

export function ssoLoggedOut(req) {
  return req.cookies?.[SSO_COOKIE] === SSO_LOGOUT;
}

function verifyOwn(token) {
  const decoded = jwt.verify(token, process.env.SECRET_JWT);
  if (decoded?.iss !== ISSUER || !decoded.email) throw new Error('No es de esta app');
  return decoded;
}

// GET /api/sessions/sso-verify: la Agenda pregunta si una cookie sf_sso emitida por el CRM es válida
export function ssoVerify(req, res) {
  try {
    const decoded = verifyOwn(req.cookies?.[SSO_COOKIE]);
    return res.json({ email: decoded.email, name: decoded.name || '' });
  } catch {
    return res.status(401).json({ message: 'Sesión no válida' });
  }
}

const peerCache = new Map(); // token -> { email, at }
async function verifyWithPeer(token) {
  const hit = peerCache.get(token);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.email;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const r = await fetch(PEER_VERIFY_URL, { headers: { cookie: `${SSO_COOKIE}=${token}` }, signal: ctrl.signal });
    if (!r.ok) return null;
    const data = await r.json();
    if (!data?.email) return null;
    if (peerCache.size > 500) peerCache.clear();
    peerCache.set(token, { email: String(data.email).toLowerCase(), at: Date.now() });
    return String(data.email).toLowerCase();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const escapeRx = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Usuario del CRM que corresponde a la cookie sf_sso (emitida por el CRM o por la Agenda)
export async function userFromSso(req) {
  const token = req.cookies?.[SSO_COOKIE];
  if (!token || token === SSO_LOGOUT) return null;
  let email = null;
  try {
    email = verifyOwn(token).email;
  } catch {
    email = await verifyWithPeer(token);
  }
  if (!email) return null;
  return User.findOne({ email: { $regex: `^${escapeRx(email)}$`, $options: 'i' }, active: { $ne: false } }).lean();
}
