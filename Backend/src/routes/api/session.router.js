import { Router } from 'express';
import { login, logout, online, register } from '../../controllers/session.controller.js';
import isAuth from '../../middlewares/isAuth.mid.js';
import isSuperAdmin from '../../middlewares/isSuperAdmin.mid.js';
import { ssoVerify, userFromSso } from '../../utils/sso.js';

const router = Router();

router.get('/sso-verify', ssoVerify); // X1: la Agenda valida acá la cookie compartida que emitió el CRM
// X1: diagnóstico (con sesión): a qué usuario del CRM lleva la cookie compartida
router.get('/sso-check', isAuth, async (req, res) => {
  const u = await userFromSso(req).catch(() => null);
  res.json({ self: req.user?.email || '', ssoUser: u?.email || null });
});
router.post('/login', login);
router.get('/online', online);
router.delete('/logout', logout);
router.post('/register', isAuth, isSuperAdmin, register);

export default router;
