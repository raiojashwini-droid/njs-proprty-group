import { describe, it, expect } from 'vitest';
import zlib from 'zlib';
import { buildInvoicePdf, getInvoiceBilling } from '../src/services/invoicePdfService.js';

const readText = (pdf) => {
  const raw = pdf.toString('latin1');
  let out = '';
  for (const m of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    try {
      const body = zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1');
      for (const tj of body.matchAll(/\[([^\]]*)\]\s*TJ/g)) {
        out += `${[...tj[1].matchAll(/<([0-9a-f]+)>/gi)].map((h) => Buffer.from(h[1], 'hex').toString('latin1')).join('')}\n`;
      }
    } catch { /* image stream */ }
  }
  return { text: out, pages: (raw.match(/\/Type \/Page\b/g) || []).length };
};

const invoice = {
  reference: 'NJS-20261216-WB',
  date: '2026-12-16T10:00:00Z',
  clientName: 'Richard Johnson',
  companyName: 'Westfields Build (Village Road) Ltd',
  billingAddress: '1-3 Old Mill Road, Hunton Bridge, WD4 8RD',
  property: 'EN1 2ET',
  serviceType: 'Level 3 Building Survey',
  subtotal: 1000,
  vatAmount: 200,
  total: 1200,
  bank: { accountName: 'NJS PROPERTY GROUP LTD', sortCode: '23-05-80', accountNumber: '46452283' },
};

describe('client invoice PDF', () => {
  it('contains every section of the layout supplied by NJS on one page', async () => {
    const { text, pages } = readText(await buildInvoicePdf(invoice));
    expect(pages).toBe(1);
    for (const part of [
      'INVOICE', 'BILL TO', 'Westfields Build (Village Road) Ltd', 'Attn: Richard Johnson', '1-3 Old Mill Road',
      'INVOICE DETAILS', 'NJS-20261216-WB', '16 December 2026', 'PROPERTY', 'EN1 2ET', 'DESCRIPTION', 'AMOUNT',
      'Level 3 Building Survey', 'Site inspection and survey report', '1,000.00', 'VAT (20%)', '200.00', 'TOTAL DUE',
      '1,200.00', 'PAYMENT BY BANK TRANSFER', 'Sort code: 23-05-80', 'Account number: 46452283',
      'Please quote NJS-20261216-WB as your payment reference.', 'NJS Property Group Ltd',
    ]) expect(text).toContain(part);
  });

  it('bills a company or a private client correctly', () => {
    expect(getInvoiceBilling({ lead: { clientType: 'COMPANY', clientCompanyName: 'A Ltd', clientCompanyAddress: '1 Road' } }))
      .toEqual({ companyName: 'A Ltd', billingAddress: '1 Road' });
    expect(getInvoiceBilling({ lead: { clientHomeAddress: '2 Lane', clientHomePostcode: 'AB1' } }))
      .toEqual({ companyName: null, billingAddress: '2 Lane, AB1' });
    expect(getInvoiceBilling({ lead: null })).toEqual({ companyName: null, billingAddress: null });
  });
});
