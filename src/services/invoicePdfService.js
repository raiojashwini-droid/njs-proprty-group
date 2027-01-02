import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import PDFDocument from 'pdfkit';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOGO_PATH = path.resolve(__dirname, '../../public/images/njs-invoice-logo.png');

const LEFT = 44;
const RIGHT = 551;
const NAVY = '#0F2C4B';
const INK = '#1F2937';
const LABEL = '#46648A';
const RULE = '#DDE1E5';

const money = (value) => {
  const num = Number(value) || 0;
  const abs = Math.abs(num).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return num < 0 ? `-£${abs}` : `£${abs}`;
};

const longDate = (value) =>
  new Date(value || Date.now()).toLocaleDateString('en-GB', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/London',
  });

/** Bill-to name and address, taken from the enquiry the same way the client portal does it. */
export const getInvoiceBilling = (job) => {
  const lead = job?.lead || {};
  const isCompany = String(lead.clientType || '').toUpperCase() === 'COMPANY' && Boolean(lead.clientCompanyName);
  return {
    companyName: isCompany ? lead.clientCompanyName : null,
    billingAddress: isCompany
      ? lead.clientCompanyAddress || null
      : [lead.clientHomeAddress, lead.clientHomePostcode].filter(Boolean).join(', ') || null,
  };
};

/**
 * Invoice PDF in the layout supplied by NJS. Keep in step with downloadInvoicePDF in
 * frontend/src/utils/pdfGenerator.js, which draws the same invoice in the client portal.
 */
export const buildInvoicePdf = ({
  reference, date, clientName, companyName, billingAddress, property, serviceType,
  subtotal, vatAmount, total, bank,
}) =>
  new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 0 });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const text = (value, x, y, { size = 11, bold = false, color = INK, align = 'left' } = {}) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).fillColor(color);
      const str = String(value);
      doc.text(str, align === 'right' ? x - doc.widthOfString(str) : x, y, { lineBreak: false, baseline: 'alphabetic' });
    };
    const wrap = (value, size, bold, width) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size);
      const lines = [];
      let line = '';
      for (const word of String(value).split(/\s+/).filter(Boolean)) {
        const next = line ? `${line} ${word}` : word;
        if (line && doc.widthOfString(next) > width) {
          lines.push(line);
          line = word;
        } else line = next;
      }
      if (line) lines.push(line);
      return lines;
    };
    const rule = (y) => doc.moveTo(LEFT, y).lineTo(RIGHT, y).lineWidth(0.8).strokeColor(RULE).stroke();

    // Header
    doc.rect(0, 0, 595.28, 12).fill(NAVY);
    if (fs.existsSync(LOGO_PATH)) doc.image(LOGO_PATH, 41, 49, { width: 138 });
    else text('NJS PROPERTY GROUP', LEFT, 100, { size: 16, bold: true, color: NAVY });
    text('INVOICE', RIGHT, 69, { size: 27, bold: true, color: NAVY, align: 'right' });
    text('Belmont House, Belmont Road, Uxbridge, UB8 1HE', LEFT, 159.5, { size: 10 });
    text('0333 305 2777  |  info@njspropertygroup.com', LEFT, 174, { size: 10 });
    rule(193.6);

    // Bill to / invoice details
    text('BILL TO', LEFT, 221.7, { size: 10, bold: true, color: LABEL });
    const billName = String(companyName || clientName || 'Valued Client').trim();
    let y = 243.9;
    wrap(billName, 13, true, 300).forEach((l) => { text(l, LEFT, y, { size: 13, bold: true }); y += 16; });
    y += 3.6;
    const details = [];
    if (companyName && clientName && clientName.trim().toLowerCase() !== billName.toLowerCase()) details.push(`Attn: ${clientName.trim()}`);
    if (billingAddress) details.push(...String(billingAddress).split(/\r?\n|,\s*/).map((s) => s.trim()).filter(Boolean));
    details.flatMap((d) => wrap(d, 11, false, 300)).forEach((l) => { text(l, LEFT, y, { size: 11 }); y += 17; });

    text('INVOICE DETAILS', 360, 221.7, { size: 10, bold: true, color: LABEL });
    text(reference, 360, 243.9, { size: 11, bold: true });
    text(longDate(date), 360, 263.5, { size: 11 });

    // Property
    y = Math.max(y, 280.5) + 26.5;
    text('PROPERTY', LEFT, y, { size: 10, bold: true, color: LABEL });
    y += 19;
    wrap(property || 'Subject Property', 13, true, RIGHT - LEFT).forEach((l) => { text(l, LEFT, y, { size: 13, bold: true }); y += 16; });
    y += 13;

    // Description / amount
    doc.rect(LEFT, y, RIGHT - LEFT, 30).fill(NAVY);
    text('DESCRIPTION', 54.6, y + 18.7, { size: 10, bold: true, color: '#FFFFFF' });
    text('AMOUNT', 539, y + 18.7, { size: 10, bold: true, color: '#FFFFFF', align: 'right' });
    y += 56.4;
    text(money(subtotal), 539, y, { size: 12, bold: true, align: 'right' });
    wrap(serviceType || 'Property Survey', 13, true, 380).forEach((l) => { text(l, 54.6, y, { size: 13, bold: true }); y += 16; });
    y += 3.6;
    text('Site inspection and survey report', 54.6, y, { size: 10 });
    y += 20.5;
    rule(y);

    // Totals
    const net = Number(subtotal) || 0;
    const vat = Number(vatAmount) || 0;
    y += 24.6;
    text('Subtotal', 334, y);
    text(money(net), 539, y, { align: 'right' });
    y += 21.3;
    text(`VAT (${net > 0 ? Math.round((vat / net) * 100) : 20}%)`, 334, y);
    text(money(vat), 539, y, { align: 'right' });
    y += 16.2;
    doc.rect(320, y, RIGHT - 320, 39).fill('#E9EDF7');
    text('TOTAL DUE', 334, y + 24.7, { size: 11, bold: true, color: NAVY });
    text(money(total), 539, y + 25.5, { size: 15, bold: true, color: NAVY, align: 'right' });
    y += 39;

    // Bank transfer (moved to a new page only if an unusually long address leaves no room)
    if (y + 170 > 830) { doc.addPage(); y = 30; }
    y += 32.5;
    text('PAYMENT BY BANK TRANSFER', LEFT, y, { size: 10, bold: true, color: LABEL });
    y += 21.3;
    text(`Account name: ${bank.accountName}`, LEFT, y);
    y += 17;
    text(`Sort code: ${bank.sortCode}`, LEFT, y);
    y += 17;
    text(`Account number: ${bank.accountNumber}`, LEFT, y);
    y += 22;
    text(`Please quote ${reference} as your payment reference.`, LEFT, y, { size: 10 });

    // Footer
    y += 43.6;
    rule(y);
    text('NJS Property Group Ltd', LEFT, y + 20.5, { size: 10, bold: true, color: LABEL });
    doc.end();
  });
