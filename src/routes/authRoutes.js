import { Router } from 'express';
import {
  register,
  login,
  getMe,
  logout,
  changePassword,
  activatePortal,
  forgotPassword,
  resetPassword,
  unlockLoginForEmail,
  logoutOtherSessions,
} from '../controllers/authController.js';
import { verifyJWT, authorizeRoles } from '../middlewares/authMiddleware.js';
import {
  loginRateLimiter,
  registerRateLimiter,
  forgotPasswordRateLimiter,
  tokenActionRateLimiter,
} from '../middlewares/rateLimiter.js';

const router = Router();

router.post('/register', registerRateLimiter, register);
router.post('/login', loginRateLimiter, login);
router.post('/logout', logout);
router.post('/activate', tokenActionRateLimiter, activatePortal);
router.post('/forgot-password', forgotPasswordRateLimiter, forgotPassword);
router.post('/reset-password', tokenActionRateLimiter, resetPassword);
router.get('/me', verifyJWT, getMe);
router.post('/change-password', verifyJWT, changePassword);
router.post('/unlock-account', verifyJWT, authorizeRoles('ADMIN'), unlockLoginForEmail);
router.post('/logout-others', verifyJWT, logoutOtherSessions);

export default router;
