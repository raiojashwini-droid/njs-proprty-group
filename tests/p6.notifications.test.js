import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import { notifyAdmins, ADMIN_ALLOWED_EVENTS } from '../src/services/adminNotificationService.js';

const signToken = (user) =>
  jwt.sign(
    {
      id: user.id,
      email: user.email,
      role: user.role,
      name: user.name,
      tokenVersion: user.tokenVersion ?? 0,
    },
    env.JWT_SECRET,
    { expiresIn: '1h' }
  );

describe('P6 Email Wording & Strict 5-Event Admin Notification Rules', () => {
  const suffix = Date.now();
  let adminUser;
  let customerUser;
  let adminToken;
  let lead;
  const createdNotifIds = [];

  beforeAll(async () => {
    const hash = await bcrypt.hash('TestPass1234!', 10);

    adminUser = await prisma.user.create({
      data: {
        name: 'P6 Admin',
        email: `p6-admin-${suffix}@test.local`,
        password: hash,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });
    customerUser = await prisma.user.create({
      data: {
        name: 'P6 Customer',
        email: `p6-cust-${suffix}@test.local`,
        password: hash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });

    adminToken = signToken(adminUser);

    lead = await prisma.lead.create({
      data: {
        reference: `P6-LEAD-${suffix}`,
        clientName: customerUser.name,
        clientEmail: customerUser.email,
        propertyAddress: '99 Registered Firm Way, London',
        postcode: 'SW1A 2AA',
        serviceType: 'RICS Level 2 Home Survey',
        status: 'NEW',
      },
    });
  });

  afterAll(async () => {
    if (createdNotifIds.length) {
      await prisma.notification.deleteMany({ where: { id: { in: createdNotifIds } } });
    }
    if (lead) {
      await prisma.quote.deleteMany({ where: { leadId: lead.id } });
      await prisma.lead.deleteMany({ where: { id: lead.id } });
    }
    await prisma.notification.deleteMany({
      where: { desc: { contains: `P6-LEAD-${suffix}` } },
    });
    const ids = [adminUser?.id, customerUser?.id].filter(Boolean);
    if (ids.length) {
      await prisma.user.deleteMany({ where: { id: { in: ids } } });
    }
  });

  it('sending/issuing a quote creates zero ADMIN notifications', async () => {
    const beforeCount = await prisma.notification.count({
      where: { role: 'ADMIN', type: 'QUOTE' },
    });

    const res = await request(app)
      .post('/api/v1/quotations-and-payments/quotes')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        leadId: lead.id,
        baseFee: 500,
        vatRate: 20,
      });

    expect(res.status).toBe(201);

    const afterCount = await prisma.notification.count({
      where: { role: 'ADMIN', type: 'QUOTE' },
    });
    expect(afterCount).toBe(beforeCount);

    // Customer notification WAS created
    const custNotif = await prisma.notification.findFirst({
      where: { userId: customerUser.id, role: 'CUSTOMER', type: 'QUOTE' },
    });
    expect(custNotif).toBeTruthy();
    if (custNotif) createdNotifIds.push(custNotif.id);
  });

  it('notifyAdmins allows ONLY the 5 specified events and sends 1 email + 1 notification per allowed event', async () => {
    expect(ADMIN_ALLOWED_EVENTS).toEqual([
      'QUOTE_REQUEST',
      'QUOTE_ACCEPTED',
      'TERMS_SIGNED',
      'PAYMENT',
      'CUSTOMER_MESSAGE',
      'RESCHEDULE_REQUESTED',
      'CANCELLATION_REQUESTED',
    ]);

    // Non-allowlisted events must NOT notify or email admins
    const sentDisallowed = [];
    const disRes = await notifyAdmins(
      'QUOTE_SENT',
      { customerName: 'Test Client', jobReference: `P6-REF-${suffix}` },
      {
        sendEmailFn: async (mail) => {
          sentDisallowed.push(mail);
          return { emailSent: true };
        },
      }
    );
    expect(disRes.notified).toBe(false);
    expect(disRes.reason).toBe('EVENT_NOT_ALLOWLISTED');
    expect(sentDisallowed).toHaveLength(0);

    // Each of the 5 allowed events produces exactly 1 email (with customer name, job ref, secure link) + 1 notification
    for (const ev of ADMIN_ALLOWED_EVENTS) {
      const sent = [];
      const result = await notifyAdmins(
        ev,
        {
          customerName: 'Natasha Test',
          jobReference: `P6-REF-${suffix}`,
          amount: ev === 'PAYMENT' ? '£600.00' : undefined,
          link: '/admin/jobs/16',
        },
        {
          sendEmailFn: async (mail) => {
            sent.push(mail);
            return { emailSent: true };
          },
        }
      );

      expect(result.notified).toBe(true);
      expect(result.notificationCreated).toBe(true);
      expect(result.emailSent).toBe(true);
      if (result.notificationId) createdNotifIds.push(result.notificationId);

      expect(sent).toHaveLength(1);
      expect(sent[0].html).toContain('Natasha Test');
      expect(sent[0].html).toContain(`P6-REF-${suffix}`);
      expect(sent[0].html).toContain('/admin/jobs/16');
    }
  });
});
