import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { prisma } from '../config/db.js';
import { ApiError } from '../utils/ApiError.js';
import { ApiResponse } from '../utils/ApiResponse.js';
import { sendViaProvider } from '../services/emailProvider.js';

/**
 * POST /api/v1/users-and-roles/admin-team/invite (OWNER only)
 * Creates an individual ADMIN account (OWNER or STAFF) with forced password change.
 */
export const inviteAdminUser = async (req, res, next) => {
  try {
    const { name, email, adminLevel = 'STAFF' } = req.body || {};
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!name || !cleanEmail) {
      throw ApiError.badRequest('Name and email are required.');
    }
    const level = adminLevel === 'OWNER' ? 'OWNER' : 'STAFF';

    const existing = await prisma.user.findUnique({ where: { email: cleanEmail } });
    if (existing) {
      throw ApiError.badRequest('A user with this email already exists.');
    }

    const tempPassword = crypto.randomBytes(16).toString('hex');
    const passwordHash = await bcrypt.hash(tempPassword, 10);

    const user = await prisma.user.create({
      data: {
        name: String(name).trim(),
        email: cleanEmail,
        password: passwordHash,
        role: 'ADMIN',
        adminLevel: level,
        status: 'ACTIVE',
        mustChangePassword: true,
      },
      select: { id: true, name: true, email: true, role: true, adminLevel: true, status: true },
    });

    const rawToken = crypto.randomBytes(24).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    await prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        tokenHash,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      },
    });

    const frontendBase = (process.env.CLIENT_URL || process.env.FRONTEND_URL || 'http://localhost:5175').split(',')[0];
    const setupUrl = `${frontendBase}/reset-password?token=${rawToken}`;

    await sendViaProvider({
      from: process.env.EMAIL_FROM || 'NJS Property Group <info@njspropertygroup.com>',
      to: [cleanEmail],
      subject: 'Your NJS Property Group Admin Account Invitation',
      html: `<p>Hello ${user.name},</p><p>You have been invited as an Admin (${level}). Set your password here: <a href="${setupUrl}">Set Password</a> (expires in 24 hours).</p>`,
      templateKey: 'ADMIN_INVITE',
      recipientRole: 'ADMIN',
    }).catch(() => {});

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'ADMIN_INVITED',
        details: `${req.user.email} invited ${cleanEmail} as ADMIN (${level})`,
      },
    });

    return ApiResponse.created(res, { user }, 'Admin user invited');
  } catch (err) {
    return next(err);
  }
};

export const setAdminStatus = (active) => async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id)) throw ApiError.badRequest('Invalid user ID');
    if (!active && id === req.user.id) {
      throw ApiError.badRequest('You cannot disable your own active owner account.');
    }

    const updated = await prisma.user.update({
      where: { id },
      data: {
        status: active ? 'ACTIVE' : 'INACTIVE',
        ...(active ? {} : { tokenVersion: { increment: 1 } }),
      },
      select: { id: true, email: true, status: true, adminLevel: true, tokenVersion: true },
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: active ? 'ADMIN_REACTIVATED' : 'ADMIN_DISABLED',
        details: `${req.user.email} ${active ? 'reactivated' : 'disabled'} admin ${updated.email} (#${id})`,
      },
    });

    return ApiResponse.success(res, { user: updated }, active ? 'Admin reactivated' : 'Admin disabled & sessions revoked');
  } catch (err) {
    return next(err);
  }
};

export const getAdminActivityLogs = async (req, res, next) => {
  try {
    const { action, userId, dateFrom, dateTo } = req.query;
    const where = {};
    if (action) where.action = { contains: String(action).trim() };
    if (userId) {
      const uid = parseInt(userId, 10);
      if (!Number.isNaN(uid)) where.userId = uid;
    }
    if (dateFrom || dateTo) {
      where.createdAt = {};
      if (dateFrom) where.createdAt.gte = new Date(dateFrom);
      if (dateTo) where.createdAt.lte = new Date(dateTo);
    }

    const logs = await prisma.auditLog.findMany({
      where,
      include: { user: { select: { id: true, name: true, email: true, role: true, adminLevel: true } } },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });

    return ApiResponse.success(res, { logs, total: logs.length });
  } catch (err) {
    return next(err);
  }
};
