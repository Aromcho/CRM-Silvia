import jwt from 'jsonwebtoken';
import { createHash, verifyHash } from '../utils/hash.util.js';
import User from '../models/User.model.js';
import Activity from '../models/Activity.model.js';
import { SSO_COOKIE, setSsoCookie, setSsoLoggedOut, ssoLoggedOut, userFromSso } from '../utils/sso.js';

function isHttps(req) {
  return req.secure || req.headers['x-forwarded-proto'] === 'https';
}

function tokenPayload(user) {
  return { id: user._id.toString(), email: user.email, role: user.role, name: user.name };
}

export async function login(req, res, next) {
  try {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ message: 'Email y contraseña requeridos' });

    const user = await User.findOne({ email, active: true });
    if (!user) return res.status(401).json({ message: 'Credenciales inválidas' });

    const valid = await verifyHash(password, user.password);
    if (!valid) return res.status(401).json({ message: 'Credenciales inválidas' });

    const token = issueSession(req, res, user);
    setSsoCookie(req, res, user); // X1: la Agenda queda abierta con la misma sesión

    await Activity.create({ type: 'user_login', description: `${user.name} inició sesión`, userId: user._id, userName: user.name, userEmail: user.email, entityType: 'user' });

    return res.json({ online: true, token, user: tokenPayload(user) });
  } catch (error) {
    return next(error);
  }
}

// Cookie de sesión propia del CRM (la de siempre)
export function issueSession(req, res, user) {
  const token = jwt.sign(tokenPayload(user), process.env.SECRET_JWT, { expiresIn: '30d' });
  const secure = isHttps(req);
  res.cookie('jwt', token, { httpOnly: true, sameSite: secure ? 'none' : 'lax', secure, maxAge: 30 * 24 * 60 * 60 * 1000 });
  return token;
}

function clearSession(req, res) {
  const secure = isHttps(req);
  res.clearCookie('jwt', { httpOnly: true, sameSite: secure ? 'none' : 'lax', secure });
}

export async function online(req, res) {
  try {
    // X1: si se cerró sesión en la Agenda, también se cierra acá
    if (ssoLoggedOut(req)) {
      if (req.cookies?.jwt) clearSession(req, res);
      return res.json({ online: false });
    }
    const token = req.cookies?.jwt;
    let user = null;
    if (token) {
      try {
        const decoded = jwt.verify(token, process.env.SECRET_JWT);
        user = await User.findById(decoded.id).lean();
      } catch { user = null; }
    }
    if (user) {
      // Sesiones abiertas antes de X1: se les agrega la cookie compartida sin pedir login de nuevo
      if (!req.cookies?.[SSO_COOKIE]) setSsoCookie(req, res, user);
      return res.json({ online: true, user: tokenPayload(user) });
    }
    // Sin sesión propia: se abre sola si ya hay sesión en la Agenda (mismo email)
    const ssoUser = await userFromSso(req);
    if (!ssoUser) return res.json({ online: false });
    issueSession(req, res, ssoUser);
    return res.json({ online: true, user: tokenPayload(ssoUser) });
  } catch {
    return res.json({ online: false });
  }
}

export async function logout(req, res) {
  clearSession(req, res);
  setSsoLoggedOut(req, res); // X1: cierra también la Agenda
  return res.json({ message: 'Sesión cerrada' });
}

export async function register(req, res, next) {
  try {
    const { email, password, name, role = 'USER', phoneNumber } = req.body;
    if (!email || !password || !name) return res.status(400).json({ message: 'Faltan campos requeridos' });

    const exists = await User.findOne({ email });
    if (exists) return res.status(409).json({ message: 'El usuario ya existe' });

    const hashed = await createHash(password);
    const user = await User.create({ email, password: hashed, name, role, phoneNumber });
    const { password: _pw, ...safeUser } = user.toObject();
    return res.status(201).json(safeUser);
  } catch (error) {
    return next(error);
  }
}
