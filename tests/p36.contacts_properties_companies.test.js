import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { runContactsPropertiesBackfill } from '../src/scripts/backfill_contacts_properties.js';

describe('P36: Contacts, Properties, Companies, Backfill Idempotency, Merge & Search', () => {
  let adminToken;
  let customerToken;

  beforeAll(async () => {
    const pwdHash = await bcrypt.hash('TestPass123!', 10);
    const admin = await prisma.user.upsert({
      where: { email: 'p36-admin@test.local' },
      update: { password: pwdHash, role: 'ADMIN', status: 'ACTIVE' },
      create: {
        name: 'P36 Admin',
        email: 'p36-admin@test.local',
        password: pwdHash,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });
    const cust = await prisma.user.create({
      data: {
        name: 'P36 Customer',
        email: `p36-cust-${Date.now()}@test.local`,
        password: pwdHash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });

    const [aLogin, cLogin] = await Promise.all([
      request(app).post('/api/v1/auth/login').send({ email: admin.email, password: 'TestPass123!' }),
      request(app).post('/api/v1/auth/login').send({ email: cust.email, password: 'TestPass123!' }),
    ]);
    adminToken = aLogin.body.data.token;
    customerToken = cLogin.body.data.token;
  });

  it('enforces ADMIN-only permissions on contacts and properties', async () => {
    const r1 = await request(app).get('/api/v1/contacts').set('Authorization', `Bearer ${customerToken}`);
    expect(r1.status).toBe(403);
    const r2 = await request(app).get('/api/v1/properties').set('Authorization', `Bearer ${customerToken}`);
    expect(r2.status).toBe(403);
  });

  it('supports returning client with 2 properties, agency reuse, search, backfill idempotency, and merge', async () => {
    const uniqueEmail = `p36-returning-${Date.now()}@example.com`;

    // Create Contact (must NOT create a User login)
    const cRes = await request(app)
      .post('/api/v1/contacts')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Returning Buyer', email: uniqueEmail, phone: '07700900111', type: 'CLIENT' });
    expect(cRes.status).toBe(201);
    const contactId = cRes.body.data.contact.id;

    const userCheck = await prisma.user.findUnique({ where: { email: uniqueEmail } });
    expect(userCheck).toBeNull();

    // Create Agency Company
    const comp = await prisma.company.create({
      data: { name: 'P36 Reuse Estates', type: 'AGENCY', status: 'ACTIVE' },
    });

    // Create 2 Properties
    const p1 = await request(app)
      .post('/api/v1/properties')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ addressLine1: '10 Oak Avenue', town: 'London', postcode: 'W5 1XX' });
    const p2 = await request(app)
      .post('/api/v1/properties')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ addressLine1: '20 Elm Street', town: 'London', postcode: 'W5 2YY' });
    expect(p1.status).toBe(201);
    expect(p2.status).toBe(201);

    // Link 2 jobs to same Contact & Agency
    const j1 = await prisma.job.create({
      data: {
        reference: `NJS-P36-1-${Date.now()}`,
        serviceType: 'RICS Level 2 Home Survey',
        propertyAddress: '10 Oak Avenue',
        postcode: 'W5 1XX',
        clientName: 'Returning Buyer',
        clientEmail: uniqueEmail,
        contactId,
        propertyId: p1.body.data.property.id,
        agentCompanyId: comp.id,
      },
    });
    const j2 = await prisma.job.create({
      data: {
        reference: `NJS-P36-2-${Date.now()}`,
        serviceType: 'RICS Level 3 Building Survey',
        propertyAddress: '20 Elm Street',
        postcode: 'W5 2YY',
        clientName: 'Returning Buyer',
        clientEmail: uniqueEmail,
        contactId,
        propertyId: p2.body.data.property.id,
        agentCompanyId: comp.id,
      },
    });

    // Search by name/email and postcode
    const searchContact = await request(app)
      .get(`/api/v1/contacts?search=${encodeURIComponent(uniqueEmail)}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(searchContact.body.data.items.some((i) => i.id === contactId)).toBe(true);

    const searchProp = await request(app)
      .get('/api/v1/properties?search=W5%202YY')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(searchProp.body.data.items.some((i) => i.id === p2.body.data.property.id)).toBe(true);

    // Contact detail shows both jobs
    const detailRes = await request(app)
      .get(`/api/v1/contacts/${contactId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(detailRes.body.data.contact.primaryJobs.length).toBe(2);

    // Merge duplicate contact keeps all job links & writes AuditLog
    const dupContact = await prisma.contact.create({
      data: { name: 'Returning Buyer Dup', email: uniqueEmail, type: 'CLIENT' },
    });
    await prisma.job.update({ where: { id: j2.id }, data: { contactId: dupContact.id } });

    const mergeRes = await request(app)
      .post('/api/v1/contacts/merge')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ keeperId: contactId, duplicateIds: [dupContact.id] });
    expect(mergeRes.status).toBe(200);

    const j2After = await prisma.job.findUnique({ where: { id: j2.id } });
    expect(j2After.contactId).toBe(contactId);

    const audit = await prisma.auditLog.findFirst({ where: { action: 'CONTACTS_MERGED' } });
    expect(audit).toBeTruthy();

    // Backfill dry-run & idempotent apply
    const unlinkedJob = await prisma.job.create({
      data: {
        reference: `NJS-P36-BF-${Date.now()}`,
        serviceType: 'RICS Level 2 Home Survey',
        propertyAddress: '99 Backfill Lane',
        postcode: 'UB1 9BF',
        clientName: 'Backfill Client',
        clientEmail: `p36-bf-${Date.now()}@example.com`,
      },
    });
    const dry = await runContactsPropertiesBackfill({ dryRun: true });
    expect(dry.jobsLinked).toBeGreaterThanOrEqual(1);

    const apply1 = await runContactsPropertiesBackfill({ dryRun: false });
    expect(apply1.jobsLinked).toBeGreaterThanOrEqual(1);

    const linkedJob = await prisma.job.findUnique({ where: { id: unlinkedJob.id } });
    expect(linkedJob.contactId).toBeTruthy();
    expect(linkedJob.propertyId).toBeTruthy();

    // Second apply must be idempotent (0 new contacts/properties/links for already-linked jobs)
    const apply2 = await runContactsPropertiesBackfill({ dryRun: false });
    expect(apply2.contactsCreated).toBe(0);
    expect(apply2.propertiesCreated).toBe(0);
    expect(apply2.jobsLinked).toBe(0);
    expect(j1.id).toBeTruthy();
  });
});
