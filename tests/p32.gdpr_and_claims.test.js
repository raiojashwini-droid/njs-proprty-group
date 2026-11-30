import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';

describe('P32: Data Protection Engineering (GDPR Export, Soft-Anonymise & AuditLog)', () => {
  let adminToken;
  let customerToken;
  let targetUserId;

  beforeAll(async () => {
    const pwdHash = await bcrypt.hash('TestPass123!', 10);
    const admin = await prisma.user.upsert({
      where: { email: 'p32-admin@test.local' },
      update: { password: pwdHash, role: 'ADMIN', status: 'ACTIVE' },
      create: {
        name: 'P32 Admin',
        email: 'p32-admin@test.local',
        password: pwdHash,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });

    const targetEmail = `p32-cust-${Date.now()}@test.local`;
    const customer = await prisma.user.create({
      data: {
        name: 'P32 Customer Name',
        email: targetEmail,
        phone: '07700900123',
        password: pwdHash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
      },
    });
    targetUserId = customer.id;

    const job = await prisma.job.create({
      data: {
        reference: `NJS-P32-${Date.now()}`,
        serviceType: 'RICS Level 2 Home Survey',
        propertyAddress: '10 Test Lane, London',
        postcode: 'W5 2AA',
        clientId: customer.id,
        clientName: customer.name,
        clientEmail: customer.email,
        clientPhone: customer.phone,
        stage: 'ENQUIRY',
      },
    });

    await prisma.invoice.create({
      data: {
        invoiceNumber: `INV-P32-${Date.now()}`,
        jobId: job.id,
        clientName: customer.name,
        clientEmail: customer.email,
        subtotal: 400,
        vatAmount: 80,
        total: 480,
        status: 'PAID',
      },
    });

    const aLogin = await request(app).post('/api/v1/auth/login').send({
      email: admin.email,
      password: 'TestPass123!',
    });
    adminToken = aLogin.body.data.token;

    const cLogin = await request(app).post('/api/v1/auth/login').send({
      email: targetEmail,
      password: 'TestPass123!',
    });
    customerToken = cLogin.body.data.token;
  });

  it('rejects non-ADMIN users with 403 on GDPR export and anonymise', async () => {
    const res1 = await request(app)
      .get(`/api/v1/users-and-roles/${targetUserId}/gdpr-export`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(res1.status).toBe(403);

    const res2 = await request(app)
      .post(`/api/v1/users-and-roles/${targetUserId}/gdpr-anonymise`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(res2.status).toBe(403);
  });

  it('exports customer data, soft-anonymises PII while preserving invoices, and writes AuditLog', async () => {
    const exp = await request(app)
      .get(`/api/v1/users-and-roles/${targetUserId}/gdpr-export`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(exp.status).toBe(200);
    expect(exp.body.data.user.id).toBe(targetUserId);
    expect(exp.body.data.invoices.length).toBeGreaterThanOrEqual(1);

    const anon = await request(app)
      .post(`/api/v1/users-and-roles/${targetUserId}/gdpr-anonymise`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(anon.status).toBe(200);

    const updatedUser = await prisma.user.findUnique({ where: { id: targetUserId } });
    expect(updatedUser.name).toBe(`Anonymised Client #${targetUserId}`);
    expect(updatedUser.email).toBe(`anonymised-${targetUserId}@redacted.local`);
    expect(updatedUser.phone).toBeNull();
    expect(updatedUser.status).toBe('INACTIVE');

    // Invoices preserved
    const invCount = await prisma.invoice.count({ where: { job: { clientId: targetUserId } } });
    expect(invCount).toBeGreaterThanOrEqual(1);

    // AuditLog entries recorded
    const logs = await prisma.auditLog.findMany({
      where: {
        action: { in: ['GDPR_DATA_EXPORT', 'GDPR_DATA_ANONYMISE'] },
        details: { contains: `user #${targetUserId}` },
      },
    });
    expect(logs.some((l) => l.action === 'GDPR_DATA_EXPORT')).toBe(true);
    expect(logs.some((l) => l.action === 'GDPR_DATA_ANONYMISE')).toBe(true);
  });
});
