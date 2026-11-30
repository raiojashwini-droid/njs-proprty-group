import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';
import { errorHandler } from '../src/middlewares/errorHandler.js';
import {
  record5xxError,
  resetMonitoringState,
} from '../src/services/monitoringService.js';
import { runGoLiveCheck } from '../scripts/golive_check.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

describe('P47: CI/CD, Health DB Check, Monitoring Alerts, Production Error Safety & Go-Live Gate', () => {
  const prevNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    resetMonitoringState();
  });

  afterEach(() => {
    process.env.NODE_ENV = prevNodeEnv;
  });

  it('GET /api/v1/health performs a real MySQL check and returns healthy status + latencyMs', async () => {
    const res = await request(app).get('/api/v1/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('healthy');
    expect(res.body.database).toBe('connected');
    expect(typeof res.body.latencyMs).toBe('number');
    expect(res.body.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('hides stack traces and internal 5xx details when NODE_ENV=production', () => {
    process.env.NODE_ENV = 'production';
    const fakeRes = {
      statusCode: 200,
      body: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        this.body = payload;
        return this;
      },
    };
    errorHandler(
      new Error('Sensitive SQL connection string detail'),
      { method: 'GET', url: '/api/v1/boom', originalUrl: '/api/v1/boom' },
      fakeRes,
      () => {}
    );
    expect(fakeRes.statusCode).toBe(500);
    expect(fakeRes.body.stack).toBeUndefined();
    expect(fakeRes.body.message).toBe('Internal Server Error');
  });

  it('triggers owner alert on repeated 5xx errors (threshold 5 in 5m) and respects cooldown', async () => {
    for (let i = 0; i < 4; i++) {
      const r = await record5xxError({ method: 'GET', path: '/test', message: 'boom' });
      expect(r.alerted).toBe(false);
    }
    const fifth = await record5xxError({ method: 'GET', path: '/test', message: 'boom' });
    expect(fifth.alerted).toBe(true);
    expect(fifth.count).toBe(5);

    // Next 5xx within cooldown should not re-alert
    const sixth = await record5xxError({ method: 'GET', path: '/test', message: 'boom' });
    expect(sixth.alerted).toBe(false);
  });

  it('golive_check.js blocks release when NODE_ENV is not production or required settings are missing', async () => {
    process.env.NODE_ENV = 'test';
    const check = await runGoLiveCheck();
    expect(check.passed).toBe(false);
    expect(check.failures.length).toBeGreaterThan(0);
  });

  it('includes CI workflow, backup script, and release/environment documentation', () => {
    const ciPath = path.join(REPO_ROOT, '.github/workflows/ci-and-release.yml');
    const backupPath = path.join(REPO_ROOT, 'backend/scripts/backup_and_restore.js');
    const envDoc = path.join(REPO_ROOT, 'docs/ENVIRONMENTS.md');
    const relDoc = path.join(REPO_ROOT, 'docs/RELEASE_CHECKLIST.md');

    expect(fs.existsSync(ciPath)).toBe(true);
    expect(fs.existsSync(backupPath)).toBe(true);
    expect(fs.existsSync(envDoc)).toBe(true);
    expect(fs.existsSync(relDoc)).toBe(true);

    const ciText = fs.readFileSync(ciPath, 'utf8');
    expect(ciText).toContain('prisma migrate deploy');
    expect(ciText).toContain('scripts/golive_check.js');
    expect(ciText).not.toContain('migrate reset');
    expect(ciText).not.toContain('migrate dev');
  });
});
