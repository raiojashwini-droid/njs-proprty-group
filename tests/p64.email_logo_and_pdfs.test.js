import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { getLogoUrl, renderEmailLogoHtml } from '../src/utils/emailLogo.js';
import { buildEmailHeader } from '../src/services/emailService.js';
import { renderAutomationTemplate } from '../src/services/emailAutomationService.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

function walkJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkJsFiles(full));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

describe('P64 Email Logo Helper, Production Safety & Template Audit', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    delete process.env.NJS_LOGO_URL;
    delete process.env.FRONTEND_URL;
    process.env.NODE_ENV = 'test';
  });

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('uses NJS_LOGO_URL when set, otherwise FRONTEND_URL + /images/njs-official-logo.png', () => {
    process.env.FRONTEND_URL = 'https://staging.njspropertygroup.com/';
    expect(getLogoUrl()).toBe('https://staging.njspropertygroup.com/images/njs-official-logo.png');

    process.env.NJS_LOGO_URL = 'https://cdn.njspropertygroup.com/logo.png';
    expect(getLogoUrl()).toBe('https://cdn.njspropertygroup.com/logo.png');
  });

  it('rejects localhost, 127.0.0.1, private IPs, and http:// in production and falls back to styled text header', () => {
    process.env.NODE_ENV = 'production';
    for (const bad of [
      'http://njspropertygroup.com',
      'https://localhost:5173',
      'https://127.0.0.1:5173',
      'https://192.168.1.10',
      'https://10.0.0.5',
    ]) {
      process.env.FRONTEND_URL = bad;
      expect(getLogoUrl()).toBeNull();
      const html = renderEmailLogoHtml({ companyName: 'NJS Property Group' });
      expect(html).not.toContain('<img');
      expect(html).toContain('NJS PROPERTY GROUP');
    }

    process.env.FRONTEND_URL = 'https://njspropertygroup.com';
    expect(getLogoUrl()).toBe('https://njspropertygroup.com/images/njs-official-logo.png');
  });

  it('renders helper logo URL with explicit width, height, and alt in email templates', async () => {
    process.env.NODE_ENV = 'production';
    process.env.FRONTEND_URL = 'https://njspropertygroup.com';
    const expectedUrl = 'https://njspropertygroup.com/images/njs-official-logo.png';

    const headerHtml = buildEmailHeader('TEST TITLE');
    expect(headerHtml).toContain(`src="${expectedUrl}"`);
    expect(headerHtml).toMatch(/width="220"\s+height="73"/);
    expect(headerHtml).toContain('alt="NJS Property Group"');

    const autoEmail = await renderAutomationTemplate('ENQUIRY_RECEIVED', {
      reference: 'ENQ-1',
      clientName: 'Test Client',
      propertyAddress: '10 Downing St',
      postcode: 'SW1A 1AA',
    });
    expect(autoEmail.html).toContain(`src="${expectedUrl}"`);
  });

  it('confirms no backend/src file contains raw.githubusercontent.com, localhost, or http:// image URLs', () => {
    const files = walkJsFiles(path.join(REPO_ROOT, 'backend/src'));
    for (const f of files) {
      const text = fs.readFileSync(f, 'utf8');
      expect(text).not.toMatch(/raw\.githubusercontent\.com/i);
      expect(text).not.toMatch(/<img[^>]+src=["']http:\/\/|<img[^>]+src=["'][^"']*localhost/i);
    }
  });

  it('confirms frontend/public/images/njs-official-logo.png exists and is under 60 KB', () => {
    const logoPath = path.join(REPO_ROOT, 'frontend/public/images/njs-official-logo.png');
    expect(fs.existsSync(logoPath)).toBe(true);
    const stat = fs.statSync(logoPath);
    expect(stat.size).toBeGreaterThan(0);
    expect(stat.size).toBeLessThan(60 * 1024);
  });
});
