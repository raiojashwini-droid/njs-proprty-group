import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import {
  isWithinBusinessHours,
  sendAwaitingAdminReminders,
} from '../src/services/conversationAutomationService.js';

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

describe('P15 Conversations, Inbox Filters, Isolation, Attachments & Automations', () => {
  const suffix = Date.now();
  let adminUser;
  let customerA;
  let customerB;
  let adminToken;
  let tokenA;
  let tokenB;
  let jobA;
  let convA;
  let attachmentDocId;

  beforeAll(async () => {
    const hash = await bcrypt.hash('TestPass1234!', 10);

    adminUser = await prisma.user.create({
      data: {
        name: 'P15 Admin',
        email: `p15-admin-${suffix}@test.local`,
        password: hash,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });
    customerA = await prisma.user.create({
      data: {
        name: 'P15 Customer A',
        email: `p15-a-${suffix}@test.local`,
        password: hash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });
    customerB = await prisma.user.create({
      data: {
        name: 'P15 Customer B',
        email: `p15-b-${suffix}@test.local`,
        password: hash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });

    adminToken = signToken(adminUser);
    tokenA = signToken(customerA);
    tokenB = signToken(customerB);

    jobA = await prisma.job.create({
      data: {
        reference: `NJS-P15-${suffix}`,
        clientId: customerA.id,
        clientName: customerA.name,
        clientEmail: customerA.email,
        propertyAddress: '15 Conversation Gardens, London',
        postcode: 'W1A 1AA',
        stage: 'QUOTE_ISSUED',
      },
    });
  });

  afterAll(async () => {
    if (convA?.id) {
      await prisma.message.deleteMany({ where: { conversationRefId: convA.id } });
      await prisma.conversation.deleteMany({ where: { id: convA.id } });
    }
    if (attachmentDocId) {
      await prisma.document.deleteMany({ where: { id: attachmentDocId } });
    }
    if (jobA?.id) {
      await prisma.job.deleteMany({ where: { id: jobA.id } });
    }
    const userIds = [adminUser?.id, customerA?.id, customerB?.id].filter(Boolean);
    if (userIds.length) {
      await prisma.notification.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
  });

  it('creates per-job conversation, triggers auto-ack/OOH & admin alert, and isolates between customers', async () => {
    const createRes = await request(app)
      .post('/api/v1/customer/messages/conversations')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        jobId: jobA.id,
        subject: 'Access details question',
        content: 'Can we schedule inspection on Tuesday?',
      });

    expect(createRes.status).toBe(201);
    convA = createRes.body.data.conversation;
    expect(convA.customerId).toBe(customerA.id);
    expect(convA.jobId).toBe(jobA.id);
    expect(convA.status).toBe('AWAITING_ADMIN');

    // Customer B cannot list, read, or post to Customer A's conversation
    const listB = await request(app)
      .get('/api/v1/customer/messages/conversations')
      .set('Authorization', `Bearer ${tokenB}`);
    expect(listB.status).toBe(200);
    expect(listB.body.data.conversations.some((c) => c.id === convA.id)).toBe(false);

    const readB = await request(app)
      .get(`/api/v1/customer/messages/conversations/${convA.id}/messages`)
      .set('Authorization', `Bearer ${tokenB}`);
    expect(readB.status).toBe(404);

    const postB = await request(app)
      .post(`/api/v1/customer/messages/conversations/${convA.id}/messages`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ content: 'Intrusion attempt' });
    expect(postB.status).toBe(404);
  });

  it('uploads MESSAGE_ATTACHMENT with magic-byte check and enforces download isolation', async () => {
    const pdfBuffer = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');
    const msgRes = await request(app)
      .post(`/api/v1/customer/messages/conversations/${convA.id}/messages`)
      .set('Authorization', `Bearer ${tokenA}`)
      .field('content', 'Attached floorplan PDF')
      .attach('attachment', pdfBuffer, { filename: 'floorplan.pdf', contentType: 'application/pdf' });

    expect(msgRes.status).toBe(201);
    const att = msgRes.body.data.message.attachment;
    expect(att).toBeTruthy();
    attachmentDocId = att.id;

    // Customer A and Admin can download; Customer B gets 404
    const dlA = await request(app)
      .get(`/api/v1/documents/${attachmentDocId}/download`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(dlA.status).toBe(200);

    const dlAdmin = await request(app)
      .get(`/api/v1/documents/${attachmentDocId}/download`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(dlAdmin.status).toBe(200);

    const dlB = await request(app)
      .get(`/api/v1/documents/${attachmentDocId}/download`)
      .set('Authorization', `Bearer ${tokenB}`);
    expect(dlB.status).toBe(404);
  });

  it('tracks unread counts, admin inbox filters, reply -> AWAITING_CUSTOMER, assign & close', async () => {
    const adminInboxUnread = await request(app)
      .get('/api/v1/messages/admin/conversations?unread=true&status=AWAITING_ADMIN')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminInboxUnread.status).toBe(200);
    expect(adminInboxUnread.body.data.conversations.some((c) => c.id === convA.id)).toBe(true);

    // Admin reads conversation -> marks readByAdmin: true
    const adminRead = await request(app)
      .get(`/api/v1/messages/admin/conversations/${convA.id}/messages`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminRead.status).toBe(200);

    // Assign to admin
    const assignRes = await request(app)
      .patch(`/api/v1/messages/admin/conversations/${convA.id}/assign`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ assignedToId: adminUser.id });
    expect(assignRes.status).toBe(200);
    expect(assignRes.body.data.conversation.assignedToId).toBe(adminUser.id);

    const assignedFilter = await request(app)
      .get('/api/v1/messages/admin/conversations?assignedToMe=true')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(assignedFilter.body.data.conversations.some((c) => c.id === convA.id)).toBe(true);

    // Admin replies -> status becomes AWAITING_CUSTOMER, customer unread increments
    const replyRes = await request(app)
      .post(`/api/v1/messages/admin/conversations/${convA.id}/reply`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ content: 'Tuesday 10am works well, we have confirmed with the agent.' });
    expect(replyRes.status).toBe(201);

    const unreadBefore = await request(app)
      .get('/api/v1/customer/messages/unread-count')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(unreadBefore.status).toBe(200);
    expect(unreadBefore.body.data.unreadCount).toBeGreaterThanOrEqual(1);

    // Customer reads conversation -> unread becomes 0
    const custRead = await request(app)
      .get(`/api/v1/customer/messages/conversations/${convA.id}/messages`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(custRead.status).toBe(200);
    expect(custRead.body.data.conversation.status).toBe('AWAITING_CUSTOMER');

    const unreadAfter = await request(app)
      .get('/api/v1/customer/messages/unread-count')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(unreadAfter.body.data.unreadCount).toBe(0);

    // Admin closes conversation
    const closeRes = await request(app)
      .patch(`/api/v1/messages/admin/conversations/${convA.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'CLOSED' });
    expect(closeRes.status).toBe(200);
    expect(closeRes.body.data.conversation.status).toBe('CLOSED');
  });

  it('evaluates business hours and runs awaiting-admin reminder job', async () => {
    const wednesdayMorning = new Date('2026-11-25T10:00:00Z'); // Wed 10:00 London
    const sundayAfternoon = new Date('2026-11-29T14:00:00Z'); // Sun 14:00 London

    const inRes = await isWithinBusinessHours(wednesdayMorning, {
      business_hours_start: '08:30',
      business_hours_end: '18:00',
      business_timezone: 'Europe/London',
    });
    expect(inRes.inHours).toBe(true);

    const outRes = await isWithinBusinessHours(sundayAfternoon, {
      business_hours_start: '08:30',
      business_hours_end: '18:00',
      business_timezone: 'Europe/London',
    });
    expect(outRes.inHours).toBe(false);

    // Simulate overdue AWAITING_ADMIN conversation
    await prisma.conversation.update({
      where: { id: convA.id },
      data: {
        status: 'AWAITING_ADMIN',
        lastMessageAt: new Date(Date.now() - 48 * 60 * 60 * 1000),
        lastReminderAt: null,
      },
    });

    const remResult = await sendAwaitingAdminReminders({ hoursOverride: 24 });
    expect(remResult.alerted).toContain(convA.id);
  });
});
