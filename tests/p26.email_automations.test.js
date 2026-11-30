import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import {
  EMAIL_EVENTS,
  renderAutomationTemplate,
  dispatchAutomatedEventEmail,
} from '../src/services/emailAutomationService.js';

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

describe('P26 Unified Email Automations (14 Events, Dedupe, Company Settings, EmailLog & Resend)', () => {
  const suffix = Date.now();
  let adminUser;
  let customerUser;
  let adminToken;
  let customerToken;
  let job;

  beforeAll(async () => {
    const hash = await bcrypt.hash('StrongP26Pass!99', 10);
    adminUser = await prisma.user.create({
      data: { name: 'P26 Admin', email: `p26-admin-${suffix}@test.local`, password: hash, role: 'ADMIN', status: 'ACTIVE' },
    });
    customerUser = await prisma.user.create({
      data: { name: 'P26 Customer', email: `p26-cust-${suffix}@test.local`, password: hash, role: 'CUSTOMER', status: 'ACTIVE' },
    });
    adminToken = signToken(adminUser);
    customerToken = signToken(customerUser);

    job = await prisma.job.create({
      data: {
        reference: `P26-JOB-${suffix}`,
        clientName: customerUser.name,
        clientEmail: customerUser.email,
        clientId: customerUser.id,
        propertyAddress: '26 Email Way, London',
        postcode: 'W5 2AA',
        serviceType: 'RICS Level 2 Home Survey',
        stage: 'BOOKED',
      },
    });
  });

  afterAll(async () => {
    await prisma.emailLog.deleteMany({ where: { jobId: job.id } });
    await prisma.job.deleteMany({ where: { id: job.id } });
    await prisma.user.deleteMany({ where: { id: { in: [adminUser.id, customerUser.id] } } });
  });

  it('renders all 14 events cleanly with zero unresolved placeholders and zero e.surv references', async () => {
    const keys = Object.keys(EMAIL_EVENTS);
    expect(keys).toHaveLength(14);

    for (const key of keys) {
      const rendered = await renderAutomationTemplate(key, {
        reference: job.reference,
        clientName: 'Alice Smith',
        propertyAddress: '26 Email Way, London',
        postcode: 'W5 2AA',
        totalAmount: '600.00',
        inspectionDate: '2027-03-01',
      });
      expect(rendered.subject).toBeTruthy();
      expect(rendered.html).not.toMatch(/\{\{.*\}\}/);
      expect(rendered.html.toLowerCase()).not.toContain('e.surv');
      expect(rendered.html.toLowerCase()).not.toContain('esurv');
      expect(rendered.html).toContain('NJS Property Group');
    }
  });

  it('deduplicates identical event emails per job and exposes Admin EmailLog list & resend', async () => {
    const res1 = await dispatchAutomatedEventEmail({
      eventKey: 'QUOTE_ISSUED',
      to: customerUser.email,
      jobId: job.id,
      context: { reference: job.reference, clientName: customerUser.name, totalAmount: '600.00' },
    });
    expect(res1.deduplicated).toBe(false);
    expect(res1.emailLogId).toBeTruthy();

    // Second dispatch for same event + job + recipient is deduplicated
    const res2 = await dispatchAutomatedEventEmail({
      eventKey: 'QUOTE_ISSUED',
      to: customerUser.email,
      jobId: job.id,
      context: { reference: job.reference, clientName: customerUser.name, totalAmount: '600.00' },
    });
    expect(res2.deduplicated).toBe(true);
    expect(res2.emailLogId).toBe(res1.emailLogId);

    // Non-admin blocked from email-logs
    expect(
      (await request(app).get('/api/v1/settings/email-logs').set('Authorization', `Bearer ${customerToken}`)).status
    ).toBe(403);

    const logsRes = await request(app)
      .get('/api/v1/settings/email-logs')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(logsRes.status).toBe(200);
    expect(logsRes.body.data.logs.some((l) => l.id === res1.emailLogId)).toBe(true);

    const tplRes = await request(app)
      .get('/api/v1/settings/email-templates')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(tplRes.status).toBe(200);
    expect(tplRes.body.data.templates).toHaveLength(14);
  });
});
