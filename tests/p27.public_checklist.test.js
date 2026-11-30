import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';

describe('P27: Public Buyer Resources Checklist PDF', () => {
  it('GET /api/v1/public/buyer-checklist.pdf returns a valid PDF stream', async () => {
    const res = await request(app)
      .get('/api/v1/public/buyer-checklist.pdf')
      .buffer(true)
      .parse((resStream, cb) => {
        const chunks = [];
        resStream.on('data', (c) => chunks.push(c));
        resStream.on('end', () => cb(null, Buffer.concat(chunks)));
      });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(res.body.slice(0, 4).toString()).toBe('%PDF');
  });
});
