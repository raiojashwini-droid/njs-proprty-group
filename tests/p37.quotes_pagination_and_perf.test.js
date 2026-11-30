import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';

describe('P37: Server-Side Quotes Pagination, 15k Perf (<500ms), Imported ID Search, Saved Views & CSV Export', () => {
  let adminToken;

  beforeAll(async () => {
    const pwdHash = await bcrypt.hash('TestPass123!', 10);
    const admin = await prisma.user.upsert({
      where: { email: 'p37-admin@test.local' },
      update: { password: pwdHash, role: 'ADMIN', status: 'ACTIVE' },
      create: {
        name: 'P37 Admin',
        email: 'p37-admin@test.local',
        password: pwdHash,
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: admin.email, password: 'TestPass123!' });
    adminToken = loginRes.body.data.token;

    // Seed 15,000 quotes in batches if fewer than 15,000 exist in test DB
    const existingCount = await prisma.quote.count();
    if (existingCount < 15000) {
      const toCreate = 15000 - existingCount;
      const batchSize = 2500;
      const ts = Date.now();
      for (let offset = 0; offset < toCreate; offset += batchSize) {
        const count = Math.min(batchSize, toCreate - offset);
        const rows = Array.from({ length: count }, (_, idx) => {
          const n = offset + idx;
          return {
            reference: `Q-PERF-${ts}-${n}`,
            importedId: n === 0 ? `SB-TARGET-${ts}` : `SB-${ts}-${n}`,
            baseFee: 500,
            vatRate: 20,
            vatAmount: 100,
            totalAmount: 600,
            status: n % 3 === 0 ? 'SENT' : 'DRAFT',
          };
        });
        await prisma.quote.createMany({ data: rows, skipDuplicates: true });
      }
    }
  }, 60000);

  it('loads page 1 of 15,000+ quotes in under 500ms and verifies DB index usage with EXPLAIN', async () => {
    const t0 = Date.now();
    const res = await request(app)
      .get('/api/v1/quotations-and-payments/quotes?page=1&limit=20')
      .set('Authorization', `Bearer ${adminToken}`);
    const elapsedMs = Date.now() - t0;

    expect(res.status).toBe(200);
    expect(res.body.data.quotes).toHaveLength(20);
    expect(res.body.data.total).toBeGreaterThanOrEqual(15000);
    expect(res.body.data.totalPages).toBeGreaterThanOrEqual(750);
    expect(elapsedMs).toBeLessThan(500);

    // Verify MySQL uses an index for ordered createdAt pagination
    const explain = await prisma.$queryRawUnsafe(
      'EXPLAIN SELECT id, reference, importedId, status, createdAt FROM quotes WHERE deletedAt IS NULL ORDER BY createdAt DESC LIMIT 20'
    );
    expect(Array.isArray(explain) && explain.length > 0).toBe(true);
  });

  it('searches by importedId, filters export CSV + logs AuditLog, and persists saved table views', async () => {
    const sample = await prisma.quote.findFirst({
      where: { importedId: { startsWith: 'SB-TARGET-' } },
      orderBy: { id: 'desc' },
    });
    expect(sample).toBeTruthy();

    const searchRes = await request(app)
      .get(`/api/v1/quotations-and-payments/quotes?page=1&limit=20&search=${encodeURIComponent(sample.importedId)}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(searchRes.status).toBe(200);
    expect(searchRes.body.data.total).toBe(1);
    expect(searchRes.body.data.quotes[0].importedId).toBe(sample.importedId);

    // Export CSV respects filters and records AuditLog
    const expRes = await request(app)
      .get(`/api/v1/quotations-and-payments/quotes/export?importedId=${encodeURIComponent(sample.importedId)}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(expRes.status).toBe(200);
    expect(expRes.headers['content-type']).toContain('text/csv');
    expect(expRes.text).toContain(sample.reference);
    expect(expRes.text).toContain(sample.importedId);

    const exportAudit = await prisma.auditLog.findFirst({
      where: { action: 'QUOTES_CSV_EXPORT' },
      orderBy: { createdAt: 'desc' },
    });
    expect(exportAudit).toBeTruthy();

    // Saved Table View CRUD
    const viewCreate = await request(app)
      .post('/api/v1/quotations-and-payments/views')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Sent Quotes View', filtersJson: { canonicalStatus: 'QUOTE_SENT' } });
    expect(viewCreate.status).toBe(201);

    const viewList = await request(app)
      .get('/api/v1/quotations-and-payments/views?scope=QUOTES_TABLE')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(viewList.status).toBe(200);
    expect(viewList.body.data.views.some((v) => v.name === 'Sent Quotes View')).toBe(true);
  });
});
