import { describe, it, expect, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { prisma } from '../src/config/db.js';
import { notifyAdmins } from '../src/services/adminNotificationService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('P81: Single Admin Email Notifications & Clean Email Headers', () => {
  const createdNotifIds = [];

  afterAll(async () => {
    if (createdNotifIds.length > 0) {
      await prisma.notification.deleteMany({
        where: { id: { in: createdNotifIds } },
      });
    }
  });

  it('creates in-app notification without sending duplicate email when skipEmail is true', async () => {
    let calls = 0;
    const res = await notifyAdmins(
      'PAYMENT',
      {
        customerName: 'P81 Test Client',
        jobReference: 'JOB-P81-001',
        amount: '£600.00',
        summary: 'Test payment verified',
        link: '/admin/jobs/1',
      },
      {
        skipEmail: true,
        sendEmailFn: async () => {
          calls += 1;
          return { emailSent: true, error: null };
        },
      }
    );

    if (res.notificationId) createdNotifIds.push(res.notificationId);
    expect(res.notified).toBe(true);
    expect(res.notificationCreated).toBe(true);
    expect(res.emailSent).toBe(false);
    expect(calls).toBe(0);
  });

  it('sends email when skipEmail is not set', async () => {
    let calls = 0;
    const res = await notifyAdmins(
      'TERMS_SIGNED',
      {
        customerName: 'P81 Test Client',
        jobReference: 'JOB-P81-002',
        summary: 'Test terms signed',
        link: '/admin/terms',
      },
      {
        sendEmailFn: async () => {
          calls += 1;
          return { emailSent: true, error: null };
        },
      }
    );

    if (res.notificationId) createdNotifIds.push(res.notificationId);
    expect(res.notified).toBe(true);
    expect(res.notificationCreated).toBe(true);
    expect(res.emailSent).toBe(true);
    expect(calls).toBe(1);
  });

  it('does not contain "Field Rota Locked" in emailService.js', () => {
    const content = fs.readFileSync(
      path.resolve(__dirname, '../src/services/emailService.js'),
      'utf8'
    );
    expect(content).not.toMatch(/Field Rota Locked/i);
  });
});
