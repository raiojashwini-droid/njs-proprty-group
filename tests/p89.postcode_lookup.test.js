import { describe, it, expect } from 'vitest';
import request from 'supertest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import app from '../src/app.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('Postcode Lookup & Property Intelligence API + Frontend Route Hygiene', () => {
  it('GET /api/v1/postcodes/W5%202AA returns 200 with postcode payload', async () => {
    const res = await request(app).get('/api/v1/postcodes/W5%202AA');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toBeTruthy();
    expect(res.body.data.postcode).toBe('W5 2AA');
    expect(res.body.data.success).toBe(true);
    expect(res.body.data.outwardCode).toBe('W5');
  });

  it('GET /api/v1/postcodes/INVALID returns 200 with data.success=false for invalid UK postcode', async () => {
    const res = await request(app).get('/api/v1/postcodes/INVALID');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.success).toBe(false);
    expect(res.body.data.isValid).toBe(false);
  });

  it('GET /api/v1/public/property-intelligence?postcode=W5%202AA returns 200 with report data', async () => {
    const res = await request(app).get('/api/v1/public/property-intelligence?postcode=W5%202AA');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toBeTruthy();
    expect(res.body.data.postcode).toBe('W5 2AA');
  });

  it('frontend publicApi.js calls plural /postcodes/ endpoint and InstantQuoteCalculator/PropertyIntelligencePage unwrap safely', () => {
    const publicApiSrc = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/api/publicApi.js'),
      'utf8'
    );
    expect(publicApiSrc).toContain('/postcodes/${encodeURIComponent(postcode)}');
    expect(publicApiSrc).not.toContain('/postcode/${encodeURIComponent(postcode)}');

    const calcSrc = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/components/home/InstantQuoteCalculator.jsx'),
      'utf8'
    );
    expect(calcSrc).toContain('res?.data?.data || res?.data || res || {}');
    expect(calcSrc).toContain('res2?.data?.data || res2?.data || res2 || null');

    const intelSrc = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/pages/public/PropertyIntelligencePage.jsx'),
      'utf8'
    );
    expect(intelSrc).toContain('res?.data?.data || res?.data || res || null');
  });
});
