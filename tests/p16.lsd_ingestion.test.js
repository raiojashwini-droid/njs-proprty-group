import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { env } from '../src/config/env.js';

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

describe('P16 LSD Ingestion (Webhook, Email/CSV Import, Normalizer & Deduplication)', () => {
  const suffix = Date.now();
  const prevSecret = process.env.LSD_WEBHOOK_SECRET;
  const prevApiKey = process.env.LSD_API_KEY;
  const testSecret = `lsd-test-secret-${suffix}`;
  const testApiKey = `lsd-test-api-key-${suffix}`;

  let adminUser;
  let customerUser;
  let adminToken;
  let customerToken;
  const createdEmails = [];

  beforeAll(async () => {
    process.env.LSD_WEBHOOK_SECRET = testSecret;
    process.env.LSD_API_KEY = testApiKey;
    const hash = await bcrypt.hash('TestPass1234!', 10);

    adminUser = await prisma.user.create({
      data: {
        name: 'P16 Admin',
        email: `p16-admin-${suffix}@test.local`,
        password: hash,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });
    customerUser = await prisma.user.create({
      data: {
        name: 'P16 Customer',
        email: `p16-cust-${suffix}@test.local`,
        password: hash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });

    adminToken = signToken(adminUser);
    customerToken = signToken(customerUser);
  });

  afterAll(async () => {
    if (prevSecret === undefined) {
      delete process.env.LSD_WEBHOOK_SECRET;
    } else {
      process.env.LSD_WEBHOOK_SECRET = prevSecret;
    }
    if (prevApiKey === undefined) {
      delete process.env.LSD_API_KEY;
    } else {
      process.env.LSD_API_KEY = prevApiKey;
    }

    if (createdEmails.length) {
      const leads = await prisma.lead.findMany({
        where: { clientEmail: { in: createdEmails } },
        select: { id: true },
      });
      const leadIds = leads.map((l) => l.id);
      if (leadIds.length) {
        await prisma.callLog.deleteMany({ where: { leadId: { in: leadIds } } });
        await prisma.lead.deleteMany({ where: { id: { in: leadIds } } });
      }
      await prisma.user.deleteMany({ where: { email: { in: createdEmails } } });
    }

    const userIds = [adminUser?.id, customerUser?.id].filter(Boolean);
    if (userIds.length) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
  });

  it('rejects webhook with invalid X-LSD-API-KEY (401) and non-admin import (403)', async () => {
    const badSecret = await request(app)
      .post('/api/v1/crm-and-leads/lsd')
      .set('X-LSD-API-KEY', 'wrong-key')
      .send({ first_name: 'Test', email: 'test@example.com' });
    expect(badSecret.status).toBe(401);

    const custImport = await request(app)
      .post('/api/v1/crm-and-leads/lsd/import')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ mode: 'email', rawText: 'Name: Test\nEmail: test@example.com' });
    expect(custImport.status).toBe(403);
  });

  it('ingests webhook lead once and flags duplicate on same externalRef without extra notification', async () => {
    const email = `lsd-webhook-${suffix}@test.local`;
    createdEmails.push(email);
    const extRef = `LSD-WH-${suffix}`;

    const beforeNotifs = await prisma.notification.count({
      where: { role: 'ADMIN', title: { contains: 'Oliver Webhook' } },
    });

    const first = await request(app)
      .post('/api/v1/crm-and-leads/lsd')
      .set('X-LSD-API-KEY', testApiKey)
      .send({
        id: extRef,
        first_name: 'Oliver',
        last_name: 'Webhook',
        email,
        telephone: '07700900111',
        postcode: 'W5 2AA',
        service: 'Level 2 Homebuyer Survey',
        extra: '42 Oakwood Ave, Ealing\nAgent holds keys',
      });
    expect(first.status).toBe(200);
    expect(first.body.data.duplicate).toBe(false);
    expect(first.body.data.source).toBe('Local Surveyors Direct');
    expect(first.body.data.leadId).toBeTruthy();

    const createdLead = await prisma.lead.findUnique({ where: { id: first.body.data.leadId } });
    expect(createdLead?.source).toBe('Local Surveyors Direct');
    expect(createdLead?.externalRef).toBe(extRef);

    const afterFirstNotifs = await prisma.notification.count({
      where: { role: 'ADMIN', title: { contains: 'Oliver Webhook' } },
    });
    expect(afterFirstNotifs).toBe(beforeNotifs + 1);

    // Second call with same id -> duplicate flagged, no extra notification
    const second = await request(app)
      .post('/api/v1/crm-and-leads/lsd')
      .set('X-LSD-API-KEY', testApiKey)
      .send({
        id: extRef,
        first_name: 'Oliver',
        last_name: 'Webhook',
        email,
        postcode: 'W5 2AA',
      });
    expect(second.status).toBe(200);
    expect(second.body.data.duplicate).toBe(true);

    const afterSecondNotifs = await prisma.notification.count({
      where: { role: 'ADMIN', title: { contains: 'Oliver Webhook' } },
    });
    expect(afterSecondNotifs).toBe(afterFirstNotifs);
  });

  it('creates one lead on pasted LSD email, flags duplicate on second paste, and notifies admin once', async () => {
    const email = `lsd-paste-${suffix}@test.local`;
    createdEmails.push(email);
    const sampleEmail = [
      'Name: Clara Paste',
      `Email: ${email}`,
      'Phone: 07700900222',
      'Address: 18 Windsor Road, Langley',
      'Postcode: SL3 8AB',
      'Survey Type: RICS Level 3 Building Survey',
      'Notes: Victorian terrace with loft conversion',
    ].join('\n');

    const beforeNotifs = await prisma.notification.count({ where: { role: 'ADMIN' } });

    const firstPaste = await request(app)
      .post('/api/v1/crm-and-leads/lsd/import')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ mode: 'email', rawText: sampleEmail });
    expect(firstPaste.status).toBe(200);
    expect(firstPaste.body.data.created.length).toBe(1);
    expect(firstPaste.body.data.duplicates.length).toBe(0);

    const afterFirstNotifs = await prisma.notification.count({ where: { role: 'ADMIN' } });
    expect(afterFirstNotifs).toBe(beforeNotifs + 1);

    // Second paste of same email (no externalRef -> deduped by email + postcode within 30 days)
    const secondPaste = await request(app)
      .post('/api/v1/crm-and-leads/lsd/import')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ mode: 'email', rawText: sampleEmail });
    expect(secondPaste.status).toBe(200);
    expect(secondPaste.body.data.created.length).toBe(0);
    expect(secondPaste.body.data.duplicates.length).toBe(1);

    const afterSecondNotifs = await prisma.notification.count({ where: { role: 'ADMIN' } });
    expect(afterSecondNotifs).toBe(afterFirstNotifs);
  });

  it('supports CSV import and inbound /lsd/email endpoint with duplicate flagging', async () => {
    const csvEmail = `lsd-csv-${suffix}@test.local`;
    const mailEmail = `lsd-mail-${suffix}@test.local`;
    createdEmails.push(csvEmail, mailEmail);

    const csvText = [
      'externalRef,clientName,clientEmail,clientPhone,propertyAddress,postcode,surveyType,notes',
      `LSD-CSV-${suffix},Henry CSV,${csvEmail},07700900333,"5 High St, Iver",SL0 9AA,RICS Level 2 Home Survey,New build`,
      `LSD-CSV-${suffix},Henry CSV,${csvEmail},07700900333,"5 High St, Iver",SL0 9AA,RICS Level 2 Home Survey,Duplicate row`,
      `LSD-BAD-${suffix},Missing Email,,,10 Bad St,W1A 1AA,RICS Level 2 Home Survey,`,
    ].join('\n');

    const csvRes = await request(app)
      .post('/api/v1/crm-and-leads/lsd/import')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ mode: 'csv', rawText: csvText });
    expect(csvRes.status).toBe(200);
    expect(csvRes.body.data.created.length).toBe(1);
    expect(csvRes.body.data.duplicates.length).toBe(1);
    expect(csvRes.body.data.errors.length).toBe(1);

    const inboundRes = await request(app)
      .post('/api/v1/crm-and-leads/lsd/email')
      .set('x-lsd-secret', testSecret)
      .send({
        text: `External Ref: LSD-INBOUND-${suffix}\nName: Maya Inbound\nEmail: ${mailEmail}\nPostcode: UB8 1QS\nSurvey Type: Damp Survey`,
      });
    expect(inboundRes.status).toBe(201);
    expect(inboundRes.body.data.duplicate).toBe(false);
  });
});
