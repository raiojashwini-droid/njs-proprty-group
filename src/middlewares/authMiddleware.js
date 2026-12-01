import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { prisma } from '../config/db.js';
import { ApiError } from '../utils/ApiError.js';
import { touchUserPresence } from '../services/userPresenceService.js';

const adminSessionActivity = new Map();

export const touchAdminSessionActivity = (userId, tokenVersion = 0) => {
  adminSessionActivity.set(`${userId}:${tokenVersion}`, Date.now());
};

export const clearAdminSessionActivity = (userId, tokenVersion = 0) => {
  adminSessionActivity.delete(`${userId}:${tokenVersion}`);
};

const getAdminIdleTimeoutMinutes = async () => {
  try {
    const row = await prisma.systemSetting.findUnique({
      where: { key: 'admin_session_idle_minutes' },
      select: { value: true },
    });
    if (row && row.value !== undefined && row.value !== '') {
      const parsed = Number.parseInt(String(row.value).trim(), 10);
      if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
  } catch {
    // Fallback to default
  }
  return 60;
};

export const verifyJWT = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw ApiError.unauthorized('Authentication required. Missing Bearer token.');
    }

    const token = authHeader.split(' ')[1];
    if (!token || token.trim() === '') {
      throw ApiError.unauthorized('Authentication required. Security token is empty.');
    }

    let decoded;
    try {
      decoded = jwt.verify(token, env.JWT_SECRET);
    } catch (tokenErr) {
      if (tokenErr.name === 'TokenExpiredError') {
        throw ApiError.unauthorized('Token expired. Please login again.');
      }
      throw ApiError.unauthorized('Invalid security token.');
    }

    if (!decoded || !decoded.id) {
      throw ApiError.unauthorized('Invalid security token payload.');
    }

    if (decoded.purpose) {
      throw ApiError.unauthorized('Invalid security token purpose.');
    }

    const user = await prisma.user.findUnique({
      where: { id: decoded.id },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        adminLevel: true,
        status: true,
        avatar: true,
        tokenVersion: true,
      },
    });

    if (!user) {
      throw ApiError.unauthorized('User not found or account no longer exists.');
    }

    if (typeof decoded.tokenVersion !== 'number' || decoded.tokenVersion !== user.tokenVersion) {
      throw ApiError.unauthorized('Session has expired or been logged out. Please login again.');
    }

    if (user.status !== 'ACTIVE') {
      throw ApiError.forbidden('Your account has been deactivated or blocked by management.');
    }

    if (user.role === 'CUSTOMER' && !env.ENABLE_CLIENT_PORTAL_LOGIN && !req.originalUrl?.includes('/messages')) {
      throw ApiError.forbidden('Client portal access is currently deactivated');
    }

    // Idle timeout for admin sessions (configurable via system_settings admin_session_idle_minutes, default 60 min)
    if (user.role === 'ADMIN') {
      const idleMinutes = await getAdminIdleTimeoutMinutes();
      const sessionKey = `${user.id}:${user.tokenVersion}`;
      const lastActive = adminSessionActivity.get(sessionKey);
      if (idleMinutes > 0 && lastActive && Date.now() - lastActive > idleMinutes * 60 * 1000) {
        adminSessionActivity.delete(sessionKey);
        throw ApiError.unauthorized('Admin session timed out due to inactivity. Please login again.');
      }
      adminSessionActivity.set(sessionKey, Date.now());
    }

    touchUserPresence(user.id, user.email);

    req.user = user;
    next();
  } catch (error) {
    next(error);
  }
};

export const authorizeRoles = (...allowedRoles) => {
  return (req, res, next) => {
    if (!req.user || !allowedRoles.includes(req.user.role)) {
      return next(
        ApiError.forbidden(
          `Access denied. Role '${req.user?.role || 'Guest'}' is not authorized to access this resource.`
        )
      );
    }
    next();
  };
};

export const authorizeOwner = (req, res, next) => {
  if (!req.user || req.user.role !== 'ADMIN' || req.user.adminLevel === 'STAFF') {
    return next(ApiError.forbidden('Owner permission required. Staff admins cannot perform this action.'));
  }
  return next();
};

export const enforceAdminIpAllowlist = async (req, res, next) => {
  try {
    if (String(process.env.ADMIN_IP_ALLOWLIST_BYPASS || '').toLowerCase() === 'true') {
      return next();
    }
    const settingEnabled = await prisma.systemSetting.findUnique({ where: { key: 'admin_ip_allowlist_enabled' } });
    if (!settingEnabled || String(settingEnabled.value).toLowerCase() !== 'true') {
      return next();
    }
    const settingList = await prisma.systemSetting.findUnique({ where: { key: 'admin_ip_allowlist' } });
    const allowedIps = String(settingList?.value || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const emergencyIp = (process.env.ADMIN_EMERGENCY_IP || '').trim();
    if (emergencyIp) allowedIps.push(emergencyIp);

    const clientIp = (req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
    if (allowedIps.length > 0 && !allowedIps.includes(clientIp)) {
      return next(ApiError.forbidden(`Admin access blocked from IP ${clientIp} by IP allow-list.`));
    }
    return next();
  } catch (err) {
    return next(err);
  }
};

