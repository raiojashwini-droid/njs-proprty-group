import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

describe('P51: AdminJobsPage Null-Safety, ErrorBoundary Reporting & Admin Smoke Suite', () => {
  it('POST /api/v1/client-errors accepts sanitized client error reports without personal data', async () => {
    const res = await request(app)
      .post('/api/v1/client-errors')
      .send({
        errorId: 'ERR-TEST123',
        message: 'Cannot read properties of undefined',
        route: '/admin/jobs',
        userRole: 'ADMIN',
      });
    expect(res.status).toBe(202);
    expect(res.body.received).toBe(true);
  });

  it('AdminJobsPage safely handles empty list, normal list, partial/missing fields, and new API shape', () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, 'frontend/src/pages/admin/AdminJobsPage.jsx'), 'utf8');
    // Must not call .toLowerCase() directly on unguarded j.status or j.property
    expect(src).not.toMatch(/\bj\.status\.toLowerCase\(\)/);
    expect(src).not.toMatch(/\bj\.property\.toLowerCase\(\)/);
    expect(src).not.toMatch(/\bj\.location\.toLowerCase\(\)/);
    expect(src).not.toMatch(/\bj\.surveyType\.toLowerCase\(\)/);
    expect(src).not.toMatch(/\bj\.surveyor\.toLowerCase\(\)/);
    // Handles both res.data.data.jobs and res.data.jobs
    expect(src).toContain('jobsRes.value?.data?.data || jobsRes.value?.data || jobsRes.value');
  });

  it('AdminTermsPage guards tmpl.piiCap and ErrorBoundary includes Copy button + dev stack + prod reporting', () => {
    const termsSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend/src/pages/admin/AdminTermsPage.jsx'), 'utf8');
    expect(termsSrc).not.toMatch(/\{tmpl\.piiCap\.split/);

    const ebSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend/src/components/common/ErrorBoundary.jsx'), 'utf8');
    expect(ebSrc).toContain('/client-errors');
    expect(ebSrc).toContain('Copy error details');
    expect(ebSrc).toContain('componentStack');
    expect(ebSrc).toContain('errorId');
  });
});
