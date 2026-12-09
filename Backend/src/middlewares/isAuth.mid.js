import jwt from 'jsonwebtoken';
import { ssoLoggedOut, userFromSso } from '../utils/sso.js';
import { issueSession } from '../controllers/session.controller.js';

export default async function isAuth(req, res, next) {
  // X1: si se cerró sesión en la Agenda, también vale acá
  if (ssoLoggedOut(req)) return res.status(401).json({ message: 'No autenticado' });
  const token = req.cookies?.jwt;
  if (token) {
    try {
      req.user = jwt.verify(token, process.env.SECRET_JWT);
      return next();
    } catch { /* vencida o inválida: se prueba la sesión compartida */ }
  }
  // X1: sin sesión propia, se abre con la de la Agenda (mismo email)
  try {
    const user = await userFromSso(req);
    if (user) {
      issueSession(req, res, user);
      req.user = { id: user._id.toString(), email: user.email, role: user.role, name: user.name };
      return next();
    }
  } catch { /* sigue como no autenticado */ }
  return res.status(401).json({ message: token ? 'Token inválido' : 'No autenticado' });
}
