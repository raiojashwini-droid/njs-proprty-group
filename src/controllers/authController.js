import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { prisma } from '../config/db.js';
import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';
import { ApiResponse } from '../utils/ApiResponse.js';
import { touchUserPresence, clearUserPresence } from '../services/userPresenceService.js';
import { validatePasswordPolicy } from '../utils/passwordPolicy.js';
import { generateActivationToken } from '../services/customerUserService.js';
import { sendPortalActivationEmail, sendPasswordResetEmail } from '../services/emailService.js';
import { clearLoginLockoutForEmail } from '../middlewares/rateLimiter.js';
import { touchAdminSessionActivity } from '../middlewares/authMiddleware.js';
import { sendViaProvider } from '../services/emailProvider.js';

const getClientIp = (req) => {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || null;
};

const recordAuthAudit = async ({ userId = null, action, details = null, ipAddress = null }) => {
  try {
    await prisma.auditLog.create({
      data: {
        userId,
        action,
        details,
        ipAddress,
      },
    });
  } catch (err) {
    console.error('[authAudit] failed:', err.message);
  }
};

const signAccessToken = (user) =>
  jwt.sign(
    {
      id: user.id,
      email: user.email,
      role: user.role,
      tokenVersion: user.tokenVersion ?? 0,
    },
    env.JWT_SECRET,
    { expiresIn: env.JWT_EXPIRES_IN }
  );

// Per-email cooldown for resending portal activation emails (10 minutes)
const ACTIVATION_RESEND_COOLDOWN_MS = 10 * 60 * 1000;
const activationResendTimestamps = new Map();

export const resetActivationResendCooldownForTests = () => {
  activationResendTimestamps.clear();
};

export const register = async (req, res, next) => {
  try {
    const { name, email, password, phone } = req.body;

    if (!env.ENABLE_CLIENT_PORTAL_LOGIN) {
      throw ApiError.forbidden('Client portal registration is currently deactivated.');
    }

    if (!name || !email || !password) {
      throw ApiError.badRequest('Name, email, and password are required');
    }

    const cleanPassword = typeof password === 'string' ? password.trim() : '';
    validatePasswordPolicy(cleanPassword);

    const cleanEmail = email.toLowerCase().trim();
    // Always perform password hashing before branching so response timing does not reveal email existence
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(cleanPassword, salt);

    const existingUser = await prisma.user.findUnique({
      where: { email: cleanEmail },
    });

    const genericMsg = 'If this email can be registered, check your inbox';

    if (existingUser) {
      // NEVER overwrite password, name, phone, or any field on existing users (including PENDING customers).
      // Only resend the activation email (rate-limited per email to once per 10 minutes) for PENDING customers.
      if (existingUser.role === 'CUSTOMER' && existingUser.status === 'PENDING') {
        const now = Date.now();
        const lastSentAt = activationResendTimestamps.get(cleanEmail) || 0;
        if (now - lastSentAt >= ACTIVATION_RESEND_COOLDOWN_MS) {
          activationResendTimestamps.set(cleanEmail, now);
          try {
            const activationToken = generateActivationToken(existingUser);
            await sendPortalActivationEmail({
              to: cleanEmail,
              clientName: existingUser.name || 'Valued Client',
              activationToken,
            });
          } catch (emailErr) {
            console.error('[register activation email error]:', emailErr.message);
          }
        }
      }
      return ApiResponse.success(res, { pendingVerification: true }, genericMsg);
    }

    const user = await prisma.user.create({
      data: {
        name: name.trim(),
        email: cleanEmail,
        password: hashedPassword,
        role: 'CUSTOMER',
        phone: phone ? String(phone).trim() : null,
        status: 'PENDING',
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        phone: true,
        status: true,
        tokenVersion: true,
        createdAt: true,
      },
    });

    activationResendTimestamps.set(cleanEmail, Date.now());
    try {
      const activationToken = generateActivationToken(user);
      await sendPortalActivationEmail({
        to: cleanEmail,
        clientName: user.name,
        activationToken,
      });
    } catch (emailErr) {
      console.error('[register activation email error]:', emailErr.message);
    }

    return ApiResponse.success(res, { pendingVerification: true }, genericMsg);
  } catch (error) {
    next(error);
  }
};

export const login = async (req, res, next) => {
  try {
    const { email, password, portalRole } = req.body;

    const cleanEmail = (email || '').trim().toLowerCase();
    const cleanPassword = typeof password === 'string' ? password.trim() : '';

    if (!cleanEmail || !cleanPassword) {
      throw ApiError.badRequest('Email and password are required');
    }

    const user = await prisma.user.findUnique({
      where: { email: cleanEmail },
      include: { surveyorProfile: true },
    });

    const ipAddress = getClientIp(req);

    if (!user) {
      await recordAuthAudit({ action: 'LOGIN_FAILED', details: `Unknown email: ${cleanEmail}`, ipAddress });
      throw ApiError.notFound('No registered account found with this email. Please register your account first.');
    }

    if (user.status === 'PENDING') {
      await recordAuthAudit({ userId: user.id, action: 'LOGIN_FAILED', details: 'Account pending email verification', ipAddress });
      throw ApiError.forbidden('Your client portal account has not been activated yet. Please check your email for the activation link to set your password.');
    }

    if (user.status === 'INACTIVE' || user.status === 'BLOCKED') {
      await recordAuthAudit({ userId: user.id, action: 'LOGIN_FAILED', details: `Account status: ${user.status}`, ipAddress });
      throw ApiError.forbidden('Your account has been deactivated or blocked by management. Please contact support.');
    }

    const isMatch = await bcrypt.compare(cleanPassword, user.password);

    if (!isMatch) {
      await recordAuthAudit({ userId: user.id, action: 'LOGIN_FAILED', details: 'Invalid password', ipAddress });
      throw ApiError.unauthorized('Invalid password. Please verify your credentials or reset your password.');
    }

    // ========================================================
    // STRICT ROLE ISOLATION PER LOGIN ENTRANCE
    // ========================================================
    if (portalRole) {
      const pRole = String(portalRole).toUpperCase();
      if (pRole === 'ADMIN' || pRole === 'SUPER_ADMIN') {
        if (user.role !== 'ADMIN') {
          throw ApiError.forbidden(
            'Access Denied: This login portal is strictly reserved for NJS Operations & Administrative personnel. Customers please use the Client Portal, and Surveyors use the Surveyor Portal.'
          );
        }
      } else if (pRole === 'SURVEYOR') {
        if (user.role !== 'SURVEYOR') {
          throw ApiError.forbidden(
            'Access Denied: This login portal is strictly reserved for RICS Field Surveyors. Customers please use the Client Portal, and Staff use the Admin Portal.'
          );
        }
      } else if (pRole === 'CUSTOMER' || pRole === 'CLIENT') {
        if (user.role !== 'CUSTOMER') {
          throw ApiError.forbidden(
            'Access Denied: This portal is strictly for Property Clients. Staff and surveyors please use the Staff Back-Office.'
          );
        }
      }
    }

    if (user.role === 'CUSTOMER' && !env.ENABLE_CLIENT_PORTAL_LOGIN) {
      throw ApiError.forbidden('Client portal login is currently deactivated. Please contact our team directly.');
    }

    if (user.status !== 'ACTIVE') {
      throw ApiError.forbidden('Your account has been deactivated or blocked by management. Please contact support.');
    }

    const token = signAccessToken(user);

    // Track admin session activity, last login IP, and send optional new sign-in alert email
    if (user.role === 'ADMIN') {
      touchAdminSessionActivity(user.id, user.tokenVersion ?? 0);
      const ua = String(req.headers['user-agent'] || '').slice(0, 250);
      const isNewIp = Boolean(user.lastLoginIp && ipAddress && user.lastLoginIp !== ipAddress);
      if (isNewIp) {
        await recordAuthAudit({
          userId: user.id,
          action: 'ADMIN_NEW_IP_LOGIN',
          details: `New IP login detected: ${ipAddress} (previous: ${user.lastLoginIp})`,
          ipAddress,
        });
      }
      await prisma.user.update({
        where: { id: user.id },
        data: { lastLoginIp: String(ipAddress || '').slice(0, 64), lastLoginUserAgent: ua },
      }).catch(() => {});

      // Non-blocking new sign-in email alert (defaults to ON unless admin_new_signin_alert === 'false')
      prisma.systemSetting
        .findUnique({ where: { key: 'admin_new_signin_alert' }, select: { value: true } })
        .then((setting) => {
          if (String(setting?.value || '').toLowerCase() === 'false') return;
          const signedInAt = new Date().toLocaleString('en-GB', { timeZone: 'Europe/London' });
          return sendViaProvider({
            to: user.email,
            subject: 'New Admin Sign-In Notice — NJS Property Group',
            html: `<p>Hello ${user.name || 'Admin'},</p><p>Your NJS Property Group admin account signed in at <strong>${signedInAt}</strong> (Europe/London) from IP <strong>${ipAddress || 'Unknown'}</strong>.</p><p>If this was not you, please change your password immediately and sign out other sessions.</p>`,
          });
        })
        .catch(() => {});
    }

    const safeUser = {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      adminLevel: user.adminLevel || 'OWNER',
      phone: user.phone,
      avatar: user.avatar,
      status: user.status,
      surveyorProfile: user.surveyorProfile || null,
    };

    // Mark user as actively online & record audit log
    touchUserPresence(user.id, user.email);
    await recordAuthAudit({ userId: user.id, action: 'LOGIN_SUCCESS', details: `Role: ${user.role}`, ipAddress });

    return ApiResponse.success(res, { user: safeUser, token }, 'Login successful');
  } catch (error) {
    next(error);
  }
};

export const getMe = async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        adminLevel: true,
        phone: true,
        avatar: true,
        status: true,
        mustChangePassword: true,
        surveyorProfile: true,
        createdAt: true,
      },
    });

    if (!user) {
      throw ApiError.notFound('User not found');
    }

    return ApiResponse.success(
      res,
      { user },
      'User retrieved successfully'
    );
  } catch (error) {
    next(error);
  }
};

export const logout = async (req, res, next) => {
  try {
    const ipAddress = getClientIp(req);
    let targetUserId = req.user?.id || null;
    let targetUserEmail = req.user?.email || null;

    if (!targetUserId) {
      const authHeader = req.headers.authorization;
      if (authHeader && authHeader.startsWith('Bearer ')) {
        const rawToken = authHeader.split(' ')[1];
        try {
          const decoded = jwt.verify(rawToken, env.JWT_SECRET, { ignoreExpiration: true });
          if (decoded?.id && !decoded?.purpose) {
            targetUserId = decoded.id;
            targetUserEmail = decoded.email || null;
          }
        } catch {
          // Ignore invalid token on logout
        }
      }
    }

    if (targetUserId) {
      await prisma.user.update({
        where: { id: targetUserId },
        data: { tokenVersion: { increment: 1 } },
      }).catch(() => {});
      clearUserPresence(targetUserId, targetUserEmail);
      await recordAuthAudit({ userId: targetUserId, action: 'LOGOUT', details: 'User signed out and session invalidated', ipAddress });
    }

    return ApiResponse.success(res, null, 'Logged out successfully');
  } catch (error) {
    next(error);
  }
};

export const changePassword = async (req, res, next) => {
  try {
    const { currentPassword, newPassword } = req.body;
    const userId = req.user.id;
    const ipAddress = getClientIp(req);

    if (!currentPassword || !newPassword) {
      throw ApiError.badRequest('Current password and new password are required');
    }

    validatePasswordPolicy(newPassword);

    const user = await prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw ApiError.notFound('User not found');
    }

    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) {
      throw ApiError.badRequest('The current password entered is incorrect');
    }

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(newPassword, salt);

    await prisma.user.update({
      where: { id: userId },
      data: {
        password: hashedPassword,
        mustChangePassword: false,
        tokenVersion: { increment: 1 },
      },
    });

    await recordAuthAudit({ userId, action: 'PASSWORD_CHANGED', details: 'Password updated and old sessions invalidated', ipAddress });

    return ApiResponse.success(res, null, 'Password updated successfully');
  } catch (error) {
    next(error);
  }
};

/**
 * Activate Client Portal account via signed 48h token and set permanent password
 */
export const activatePortal = async (req, res, next) => {
  try {
    const { token, password } = req.body;

    if (!token) {
      throw ApiError.badRequest('Activation token is required.');
    }

    const cleanPassword = typeof password === 'string' ? password.trim() : '';
    if (!cleanPassword) {
      throw ApiError.badRequest('Password is required to activate your account.');
    }
    validatePasswordPolicy(cleanPassword);

    let payload;
    try {
      payload = jwt.verify(token, env.JWT_SECRET);
    } catch (jwtErr) {
      if (jwtErr.name === 'TokenExpiredError') {
        throw ApiError.badRequest('Activation link has expired (48-hour limit). Please request a new activation link.');
      }
      throw ApiError.badRequest('Invalid or corrupted activation link.');
    }

    if (payload.purpose !== 'portal_activation') {
      throw ApiError.badRequest('Invalid token purpose.');
    }

    const cleanEmail = (payload.email || '').toLowerCase().trim();
    const user = await prisma.user.findFirst({
      where: {
        OR: [
          ...(payload.id ? [{ id: payload.id }] : []),
          ...(cleanEmail ? [{ email: cleanEmail }] : []),
        ],
      },
    });

    if (!user) {
      throw ApiError.notFound('Customer account not found for this activation token.');
    }

    if (user.status !== 'PENDING') {
      throw ApiError.badRequest('Activation link has already been used or account is already active.');
    }

    if (typeof payload.tokenVersion !== 'number' || payload.tokenVersion !== user.tokenVersion) {
      throw ApiError.badRequest('Activation link has already been used or invalidated.');
    }

    const salt = await bcrypt.genSalt(10);
    const nextPassword = await bcrypt.hash(cleanPassword, salt);

    const updateResult = await prisma.user.updateMany({
      where: {
        id: user.id,
        status: 'PENDING',
        tokenVersion: payload.tokenVersion,
      },
      data: {
        password: nextPassword,
        status: 'ACTIVE',
        tokenVersion: { increment: 1 },
      },
    });

    if (updateResult.count === 0) {
      throw ApiError.badRequest('Activation link has already been used.');
    }

    const updatedUser = await prisma.user.findUnique({
      where: { id: user.id },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        phone: true,
        avatar: true,
        status: true,
        tokenVersion: true,
        createdAt: true,
      },
    });

    // Link jobs only after email verification / portal activation
    try {
      await prisma.job.updateMany({
        where: { clientEmail: updatedUser.email.toLowerCase().trim(), clientId: null },
        data: { clientId: updatedUser.id },
      });
    } catch {
      // Non-blocking sync
    }

    const authToken = signAccessToken(updatedUser);

    touchUserPresence(updatedUser.id, updatedUser.email);

    return ApiResponse.success(
      res,
      { user: updatedUser, token: authToken },
      'Your Client Portal account has been activated successfully!'
    );
  } catch (error) {
    next(error);
  }
};

export const forgotPassword = async (req, res, next) => {
  try {
    const cleanEmail = String(req.body?.email || '').toLowerCase().trim();
    const genericMsg = 'If an account exists for that email, password reset instructions have been sent.';

    if (!cleanEmail || !cleanEmail.includes('@')) {
      return ApiResponse.success(res, null, genericMsg);
    }

    const user = await prisma.user.findUnique({ where: { email: cleanEmail } });
    if (user && user.status !== 'BLOCKED' && user.status !== 'INACTIVE') {
      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000);

      await prisma.passwordResetToken.create({
        data: {
          userId: user.id,
          tokenHash,
          expiresAt,
        },
      });

      const frontendBase = (process.env.FRONTEND_URL || process.env.CLIENT_URL || 'http://localhost:5175').split(',')[0].trim().replace(/\/+$/, '');
      const resetUrl = `${frontendBase}/reset-password?token=${rawToken}`;

      try {
        await sendPasswordResetEmail({
          to: user.email,
          clientName: user.name,
          resetUrl,
        });
      } catch (mailErr) {
        console.error('[forgotPassword email error]:', mailErr.message);
      }
    }

    return ApiResponse.success(res, null, genericMsg);
  } catch (error) {
    next(error);
  }
};

export const resetPassword = async (req, res, next) => {
  try {
    const { token, password } = req.body;
    const ipAddress = getClientIp(req);

    if (!token || typeof token !== 'string') {
      throw ApiError.badRequest('Password reset token is required.');
    }

    validatePasswordPolicy(password);

    const tokenHash = crypto.createHash('sha256').update(token.trim()).digest('hex');
    const resetRecord = await prisma.passwordResetToken.findUnique({
      where: { tokenHash },
      include: { user: true },
    });

    if (!resetRecord || resetRecord.usedAt || resetRecord.expiresAt <= new Date()) {
      throw ApiError.badRequest('This password reset link is invalid or has expired.');
    }

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);

    await prisma.$transaction([
      prisma.user.update({
        where: { id: resetRecord.userId },
        data: {
          password: hashedPassword,
          status: resetRecord.user.status === 'PENDING' ? 'ACTIVE' : resetRecord.user.status,
          tokenVersion: { increment: 1 },
        },
      }),
      prisma.passwordResetToken.update({
        where: { id: resetRecord.id },
        data: { usedAt: new Date() },
      }),
    ]);

    await recordAuthAudit({
      userId: resetRecord.userId,
      action: 'PASSWORD_RESET',
      details: 'Password reset via single-use token; old sessions invalidated',
      ipAddress,
    });

    return ApiResponse.success(res, null, 'Your password has been reset successfully. You can now sign in.');
  } catch (error) {
    next(error);
  }
};

export const unlockLoginForEmail = async (req, res, next) => {
  try {
    const cleanEmail = String(req.body?.email || '').toLowerCase().trim();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      throw ApiError.badRequest('A valid email address is required.');
    }

    const clearedCount = await clearLoginLockoutForEmail(cleanEmail);
    await recordAuthAudit({
      userId: req.user?.id || null,
      action: 'LOGIN_LOCKOUT_CLEARED',
      details: `Admin cleared login rate-limit lockout for ${cleanEmail} (${clearedCount} entries)`,
      ipAddress: getClientIp(req),
    });

    return ApiResponse.success(
      res,
      { email: cleanEmail, clearedEntries: clearedCount },
      `Login lockout cleared for ${cleanEmail}.`
    );
  } catch (error) {
    next(error);
  }
};

export const logoutOtherSessions = async (req, res, next) => {
  try {
    const updated = await prisma.user.update({
      where: { id: req.user.id },
      data: { tokenVersion: { increment: 1 } },
      include: { surveyorProfile: true },
    });
    const newToken = signAccessToken(updated);
    await recordAuthAudit({
      userId: updated.id,
      action: 'LOGOUT_OTHER_SESSIONS',
      details: 'All other active sessions invalidated via tokenVersion increment',
      ipAddress: getClientIp(req),
    });
    return ApiResponse.success(res, { token: newToken }, 'All other sessions signed out.');
  } catch (error) {
    return next(error);
  }
};
