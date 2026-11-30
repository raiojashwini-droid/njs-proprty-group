import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';
import { prisma } from '../src/config/db.js';
import {
  ingestApprovedFeeds,
  listApprovedPulseItems,
  truncateExcerpt,
  sanitizeCommentaryBody,
} from '../src/services/propertyPulseService.js';

describe('P31: Property Pulse (Ingestion Dedupe, Sanitisation, Fallback & Commentary)', () => {
  beforeEach(async () => {
    await prisma.newsItem.deleteMany({
      where: {
        OR: [
          { sourceUrl: { contains: 'p31-test.gov.uk' } },
          { title: { contains: '[P31-TEST]' } },
        ],
      },
    });
  });

  it('ingests approved feeds with dedupe, <300 char excerpt, XSS sanitisation, and failure fallback', async () => {
    const sampleAtom = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <entry>
          <title>[P31-TEST] UK Housing Update &lt;script&gt;alert(1)&lt;/script&gt;</title>
          <link href="https://p31-test.gov.uk/news/housing-update-1" />
          <updated>2026-11-27T10:00:00Z</updated>
          <summary>&lt;p onclick="alert(1)"&gt;${'A'.repeat(350)}&lt;/p&gt;</summary>
        </entry>
      </feed>`;

    const firstRun = await ingestApprovedFeeds(async (url) => {
      if (url.includes('land-registry')) throw new Error('Simulated feed timeout');
      return sampleAtom;
    });

    expect(firstRun.inserted).toBe(1);
    expect(firstRun.errors.length).toBe(1); // Land Registry failed gracefully

    // Second run with identical feed & failure must deduplicate
    const secondRun = await ingestApprovedFeeds(async (url) => {
      if (url.includes('land-registry')) throw new Error('Simulated feed timeout');
      return sampleAtom;
    });
    expect(secondRun.inserted).toBe(0);
    expect(secondRun.skipped).toBeGreaterThanOrEqual(1);

    const items = await listApprovedPulseItems({ limit: 50 });
    const ingested = items.find((i) => i.sourceUrl === 'https://p31-test.gov.uk/news/housing-update-1');
    expect(ingested).toBeTruthy();
    expect(ingested.title).not.toContain('<script>');
    expect(ingested.excerpt.length).toBeLessThanOrEqual(300);

    // Fallback: even if all feeds fail, DB still returns last good items
    const failedRun = await ingestApprovedFeeds(async () => {
      throw new Error('All feeds offline');
    });
    expect(failedRun.errors.length).toBe(2);
    const afterFail = await listApprovedPulseItems({ limit: 50 });
    expect(afterFail.some((i) => i.id === ingested.id)).toBe(true);
  });

  it('sanitises commentary HTML and truncates excerpts under 300 chars', () => {
    const dirty = '<p>Safe text</p><script>evil()</script><iframe src="x"></iframe><a href="javascript:alert(1)" onclick="hack()">link</a>';
    const clean = sanitizeCommentaryBody(dirty);
    expect(clean).not.toContain('<script>');
    expect(clean).not.toContain('<iframe');
    expect(clean).not.toContain('javascript:');
    expect(clean).not.toContain('onclick=');

    const ex = truncateExcerpt('word '.repeat(100), 280);
    expect(ex.length).toBeLessThanOrEqual(280);
  });

  it('serves approved public Property Pulse items via GET /api/v1/public/property-pulse', async () => {
    const res = await request(app).get('/api/v1/public/property-pulse?limit=5');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.data)).toBe(true);
  });
});
