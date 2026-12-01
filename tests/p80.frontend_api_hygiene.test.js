import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, it, expect, afterEach, vi } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const FRONTEND_SRC = path.join(REPO_ROOT, 'frontend/src');

function walkFiles(dir, exts) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, exts));
    } else if (exts.some((e) => entry.name.endsWith(e))) {
      results.push(full);
    }
  }
  return results;
}

describe('P80: Frontend Single API Client & Absolute VITE_API_URL Routing', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('contains no relative fetch("/api...) or direct auth token localStorage reads outside apiClient/AuthContext', () => {
    const files = walkFiles(FRONTEND_SRC, ['.js', '.jsx']);
    const relativeFetchRx = /\bfetch\s*\(\s*['"`]\/api/;
    const tokenStorageRx = /localStorage\.(?:getItem|setItem|removeItem)\s*\(\s*['"`]property_group_(?:auth_)?token['"`]/;

    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      expect(content, `Relative fetch("/api...") found in ${file}`).not.toMatch(relativeFetchRx);

      const rel = path.relative(FRONTEND_SRC, file).replace(/\\/g, '/');
      if (rel !== 'api/apiClient.js' && rel !== 'auth/AuthContext.jsx') {
        expect(content, `Direct auth token localStorage access found in ${file}`).not.toMatch(tokenStorageRx);
      }
    }
  });

  it('routes surveyor, customer, and admin API calls to VITE_API_URL origin and never to relative /api', async () => {
    const fakeOrigin = 'https://fake-api.njs-test.example/api/v1';
    const calledUrls = [];

    vi.stubGlobal('window', {
      location: { hostname: 'njs-property.netlify.app', pathname: '/surveyor/dashboard', search: '' },
      dispatchEvent: vi.fn(),
    });
    vi.stubGlobal('localStorage', {
      getItem: vi.fn((k) => (k === 'property_group_auth_token' ? 'test-jwt-token' : null)),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url) => {
        calledUrls.push(String(url));
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'application/json']]),
          json: async () => ({ success: true, data: {} }),
          text: async () => JSON.stringify({ success: true, data: {} }),
        };
      })
    );

    // Stub import.meta.env.VITE_API_URL via dynamic import with query param or direct module check
    const apiClientPath = path.join(FRONTEND_SRC, 'api/apiClient.js');
    const source = fs.readFileSync(apiClientPath, 'utf8').replace(
      'import.meta.env.VITE_API_URL',
      JSON.stringify(fakeOrigin)
    );
    const dataUrl = `data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`;
    const { api, getApiBaseUrl } = await import(dataUrl);

    expect(getApiBaseUrl()).toBe(fakeOrigin);

    const endpoints = [
      '/surveyor/my-jobs',
      '/customer/my-dashboard',
      '/crm-and-leads',
      '/survey-jobs',
      '/messages',
      '/terms-and-documents/terms',
    ];
    for (const ep of endpoints) {
      await api.get(ep);
    }

    expect(calledUrls.length).toBe(endpoints.length);
    for (const u of calledUrls) {
      expect(u.startsWith(`${fakeOrigin}/`)).toBe(true);
      expect(u.startsWith('/api')).toBe(false);
    }
  });
});
