import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { prisma } from '../src/config/db.js';
import { normalizeUkPhoneForStorage } from '../src/utils/phoneNormalizer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../..');

const CSV_DIRS = [
  path.join(ROOT_DIR, 'SURVEY BOOKER FILES'),
  path.join(ROOT_DIR, 'client_requirements', 'natasha2798-attachments (9)'),
  path.join(ROOT_DIR, 'client_requirements', 'natasha2798-attachments (10)'),
  path.join(ROOT_DIR, 'client requirement'),
];

function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      if (inQuotes && text[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      row.push(cur);
      cur = '';
    } else if ((ch === '\n' || ch === '\r') && !inQuotes) {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cur);
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur !== '' || row.length > 0) {
    row.push(cur);
    if (row.some((c) => c.trim() !== '')) rows.push(row);
  }
  return rows;
}

function cleanVal(v) {
  const s = String(v ?? '').trim();
  if (!s || s === '-' || /^n\/a$/i.test(s) || /^none$/i.test(s) || /^null$/i.test(s)) return '';
  return s;
}

function cleanEmail(v) {
  const s = cleanVal(v).toLowerCase();
  if (!s || !s.includes('@') || s.endsWith('@historical.local')) return '';
  return s;
}

function extractUkPostcode(addr) {
  const m = String(addr || '').toUpperCase().match(/\b([A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2})\b/);
  return m ? m[1].replace(/\s+/, ' ').trim() : '';
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseSurveyBookerNote(rawNote) {
  const clean = stripHtml(rawNote);
  if (!clean) return null;
  const descMatch = clean.match(/Description:\s*(.+)$/i);
  const text = (descMatch ? descMatch[1] : clean).trim();
  if (!text) return null;
  const dateMatch = clean.match(/Date\/Time:\s*([^,]+(?:,\s*[^,]+)?),\s*Description:/i);
  const surveyorMatch = clean.match(/surveyorID:\s*([^,]+)/i);
  return {
    text,
    dateStr: dateMatch ? dateMatch[1].trim() : null,
    staff: surveyorMatch ? `SurveyBooker (${surveyorMatch[1].trim()})` : 'SurveyBooker',
  };
}

function collectAllRecords() {
  const bySurveyId = new Map();
  let filesScanned = 0;
  let rowsScanned = 0;

  for (const dir of CSV_DIRS) {
    if (!fs.existsSync(dir)) continue;
    const files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.csv'));
    for (const file of files) {
      const fullPath = path.join(dir, file);
      const raw = fs.readFileSync(fullPath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = parseCsvRows(raw);
      if (parsed.length < 2) continue;
      filesScanned += 1;
      const headers = parsed[0].map((h) => h.trim());
      const idx = (name) => headers.findIndex((h) => h.toLowerCase() === name.toLowerCase());

      const iSurveyId = idx('SurveyID');
      if (iSurveyId === -1) continue;

      const iEmail = idx('Customer Email Address');
      const iBillingEmail = idx('Billing email');
      const iCorrAddr = idx('Correspondence address');
      const iName = idx('Name');
      const iAddress = idx('Address');
      const iPropVal = idx('Property value');
      const iUprn = idx('UPRN');
      const iBedrooms = idx('Bedrooms');
      const iPropType = idx('Property Type');
      const iPropLink = idx('Property Link');
      const iTenure = idx('Property Tenure');
      const iListed = idx('Listed building');
      const iAccessName = idx('Access Name');
      const iAccessNumber = idx('Access Number');
      const iAccessEmail = idx('Access Email');
      const iAccessAddress = idx('Access Address');
      const noteCols = ['Note 1', 'Note 2', 'Note 3', 'Note 4']
        .map((n) => idx(n))
        .filter((k) => k !== -1);

      for (let r = 1; r < parsed.length; r += 1) {
        const row = parsed[r];
        const sid = cleanVal(row[iSurveyId]);
        if (!sid) continue;
        rowsScanned += 1;

        const rec = bySurveyId.get(sid) || { surveyId: sid, notes: [] };
        if (iName !== -1 && !rec.name) rec.name = cleanVal(row[iName]);
        if (iEmail !== -1 && !rec.email) rec.email = cleanEmail(row[iEmail]);
        if (iBillingEmail !== -1 && !rec.email) rec.email = cleanEmail(row[iBillingEmail]);
        if (iCorrAddr !== -1 && !rec.correspondenceAddress) rec.correspondenceAddress = cleanVal(row[iCorrAddr]);
        if (iAddress !== -1 && !rec.address) rec.address = cleanVal(row[iAddress]);
        if (iPropVal !== -1 && !rec.propertyValue) {
          const num = parseFloat(String(row[iPropVal] || '').replace(/[£,\s]/g, ''));
          if (!Number.isNaN(num) && num > 0) rec.propertyValue = num;
        }
        if (iUprn !== -1 && !rec.uprn) rec.uprn = cleanVal(row[iUprn]);
        if (iBedrooms !== -1 && rec.bedrooms == null) {
          const b = parseInt(cleanVal(row[iBedrooms]), 10);
          if (!Number.isNaN(b) && b >= 0) rec.bedrooms = b;
        }
        if (iPropType !== -1 && !rec.propertyType) rec.propertyType = cleanVal(row[iPropType]);
        if (iPropLink !== -1 && !rec.propertyLink) rec.propertyLink = cleanVal(row[iPropLink]);
        if (iTenure !== -1 && !rec.tenure) rec.tenure = cleanVal(row[iTenure]);
        if (iListed !== -1 && !rec.listedBuilding) rec.listedBuilding = cleanVal(row[iListed]);
        if (iAccessName !== -1 && !rec.accessName) rec.accessName = cleanVal(row[iAccessName]);
        if (iAccessNumber !== -1 && !rec.accessNumber) {
          const num = cleanVal(row[iAccessNumber]);
          if (num) rec.accessNumber = normalizeUkPhoneForStorage(num) || num;
        }
        if (iAccessEmail !== -1 && !rec.accessEmail) rec.accessEmail = cleanEmail(row[iAccessEmail]);
        if (iAccessAddress !== -1 && !rec.accessAddress) rec.accessAddress = cleanVal(row[iAccessAddress]);

        for (const ni of noteCols) {
          const parsedNote = parseSurveyBookerNote(row[ni]);
          if (parsedNote && !rec.notes.some((x) => x.text === parsedNote.text)) {
            rec.notes.push(parsedNote);
          }
        }
        bySurveyId.set(sid, rec);
      }
    }
  }

  return { filesScanned, rowsScanned, uniqueSurveys: bySurveyId.size, bySurveyId };
}

async function runBackfill({ apply = false } = {}) {
  const { filesScanned, rowsScanned, uniqueSurveys, bySurveyId } = collectAllRecords();
  let withEmail = 0;
  let withAccessNumber = 0;
  let withNotes = 0;
  for (const r of bySurveyId.values()) {
    if (r.email) withEmail += 1;
    if (r.accessNumber) withAccessNumber += 1;
    if (r.notes.length > 0) withNotes += 1;
  }

  if (!apply) {
    console.log(JSON.stringify({ mode: 'parse-only', filesScanned, rowsScanned, uniqueSurveys, withEmail, withAccessNumber, withNotes }, null, 2));
    return;
  }

  const leads = await prisma.lead.findMany({
    where: { OR: [{ externalRef: { not: null } }, { reference: { startsWith: 'SB-' } }] },
    select: {
      id: true, externalRef: true, reference: true, clientEmail: true, clientHomeAddress: true, clientHomePostcode: true,
      propertyAddress: true, postcode: true, estimatedValue: true, uprn: true, bedrooms: true,
      propertyType: true, propertyLink: true, tenure: true, listedBuilding: true,
      estateAgentName: true, estateAgentPhone: true, estateAgentEmail: true,
    },
  });

  const jobs = await prisma.job.findMany({
    where: { OR: [{ externalRef: { not: null } }, { reference: { startsWith: 'SB-' } }] },
    select: {
      id: true, externalRef: true, reference: true, contactId: true, clientName: true, clientEmail: true, clientHomeAddress: true, clientHomePostcode: true,
      propertyAddress: true, postcode: true, uprn: true, bedrooms: true,
      propertyLink: true, tenure: true, listedBuilding: true,
      estateAgentName: true, estateAgentPhone: true, estateAgentEmail: true, accessInstructions: true,
    },
  });

  let leadsUpdated = 0;
  let jobsUpdated = 0;
  let notesInserted = 0;

  const isBlankEmail = (e) => !e || e.endsWith('@historical.local');
  const isBlankAddr = (a) => !a || /^surveybooker imported property$/i.test(a.trim()) || /^uk property$/i.test(a.trim());

  const existingAllLogs = await prisma.callLog.findMany({
    select: { leadId: true, jobId: true, summary: true },
  });
  const leadNotesSetMap = new Map();
  const jobNotesSetMap = new Map();
  for (const log of existingAllLogs) {
    const txt = (log.summary || '').trim();
    if (!txt) continue;
    if (log.leadId) {
      if (!leadNotesSetMap.has(log.leadId)) leadNotesSetMap.set(log.leadId, new Set());
      leadNotesSetMap.get(log.leadId).add(txt);
    }
    if (log.jobId) {
      if (!jobNotesSetMap.has(log.jobId)) jobNotesSetMap.set(log.jobId, new Set());
      jobNotesSetMap.get(log.jobId).add(txt);
    }
  }

  const pendingCallLogs = [];

  const withTimeout = (promise, ms = 8000) =>
    Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('DB_TIMEOUT')), ms)),
    ]);

  const runInBatches = async (items, size, label, fn) => {
    for (let i = 0; i < items.length; i += size) {
      await Promise.allSettled(items.slice(i, i + size).map((item) => withTimeout(fn(item), 8000)));
      if ((i + size) % 500 === 0 || i + size >= items.length) {
        console.log(`[backfill] ${label}: ${Math.min(i + size, items.length)}/${items.length}`);
      }
    }
  };

  const leadsToUpdate = [];
  for (const l of leads) {
    const sid = cleanVal(l.externalRef) || (String(l.reference || '').startsWith('SB-') ? String(l.reference).slice(3) : '');
    const rec = bySurveyId.get(sid);
    if (!rec) continue;
    const data = {};
    if (isBlankEmail(l.clientEmail) && rec.email) data.clientEmail = rec.email;
    if (!l.clientHomeAddress && rec.correspondenceAddress) {
      data.clientHomeAddress = rec.correspondenceAddress;
      const hpc = extractUkPostcode(rec.correspondenceAddress);
      if (hpc && !l.clientHomePostcode) data.clientHomePostcode = hpc;
    }
    if (isBlankAddr(l.propertyAddress) && rec.address) {
      data.propertyAddress = rec.address;
      const pc = extractUkPostcode(rec.address);
      if (pc && (!l.postcode || l.postcode === 'N/A')) data.postcode = pc;
    }
    if (!l.estimatedValue && rec.propertyValue) data.estimatedValue = rec.propertyValue;
    if (!l.uprn && rec.uprn) data.uprn = rec.uprn;
    if (l.bedrooms == null && rec.bedrooms != null) data.bedrooms = rec.bedrooms;
    if (!l.propertyType && rec.propertyType) data.propertyType = rec.propertyType;
    if (!l.propertyLink && rec.propertyLink) data.propertyLink = rec.propertyLink;
    if (!l.tenure && rec.tenure) data.tenure = rec.tenure;
    if (!l.listedBuilding && rec.listedBuilding) data.listedBuilding = rec.listedBuilding;
    if (!l.estateAgentName && rec.accessName) data.estateAgentName = rec.accessName;
    if (!l.estateAgentPhone && rec.accessNumber) data.estateAgentPhone = rec.accessNumber;
    if (!l.estateAgentEmail && rec.accessEmail) data.estateAgentEmail = rec.accessEmail;
    if (Object.keys(data).length > 0) leadsToUpdate.push({ id: l.id, data });

    if (rec.notes.length > 0) {
      if (!leadNotesSetMap.has(l.id)) leadNotesSetMap.set(l.id, new Set());
      const existingLeadSet = leadNotesSetMap.get(l.id);
      for (const n of rec.notes) {
        if (existingLeadSet.has(n.text)) continue;
        pendingCallLogs.push({
          leadId: l.id,
          callerName: l.clientName || rec.name || 'SurveyBooker Note',
          handlerName: n.staff || 'SurveyBooker',
          direction: 'Inbound',
          summary: n.text,
        });
        existingLeadSet.add(n.text);
      }
    }
  }
  const trunc = (v, n) => (v == null ? null : String(v).slice(0, n));
  const bulkUpdateRows = async (tableName, colDefs, rows, label) => {
    let total = 0;
    const chunkSize = 200;
    for (let i = 0; i < rows.length; i += chunkSize) {
      const chunk = rows.slice(i, i + chunkSize);
      const activeCols = colDefs.filter(([col]) => chunk.some((r) => r.data[col] !== undefined));
      if (activeCols.length === 0) {
        total += chunk.length;
        continue;
      }
      const params = [];
      const setParts = [];
      for (const [col, , maxLen] of activeCols) {
        const colRows = chunk.filter((r) => r.data[col] !== undefined);
        const whenSql = colRows.map((r) => {
          let val = r.data[col];
          if (val !== null && maxLen) val = trunc(val, maxLen);
          params.push(r.id, val);
          return 'WHEN ? THEN ?';
        }).join(' ');
        setParts.push(`\`${col}\` = CASE id ${whenSql} ELSE \`${col}\` END`);
      }
      const idPlaceholders = chunk.map((r) => {
        params.push(r.id);
        return '?';
      }).join(',');
      const sql = `UPDATE \`${tableName}\` SET ${setParts.join(', ')} WHERE id IN (${idPlaceholders})`;
      await prisma.$executeRawUnsafe(sql, ...params);
      total += chunk.length;
      if (total % 1000 === 0 || total >= rows.length) {
        console.log(`[backfill] ${label}: ${total}/${rows.length}`);
      }
    }
    return total;
  };

  console.log(`[backfill] leads needing update: ${leadsToUpdate.length}, queued lead notes: ${pendingCallLogs.length}`);
  leadsUpdated = await bulkUpdateRows(
    'leads',
    [
      ['clientEmail', 'text', null],
      ['clientHomeAddress', 'text', 255],
      ['clientHomePostcode', 'text', 32],
      ['propertyAddress', 'text', null],
      ['postcode', 'text', null],
      ['estimatedValue', 'double precision', null],
      ['uprn', 'text', 64],
      ['bedrooms', 'integer', null],
      ['propertyType', 'text', null],
      ['propertyLink', 'text', null],
      ['tenure', 'text', 32],
      ['listedBuilding', 'text', 16],
      ['estateAgentName', 'text', 191],
      ['estateAgentPhone', 'text', 64],
      ['estateAgentEmail', 'text', 191],
    ],
    leadsToUpdate,
    'leads'
  );

  const jobsToUpdate = [];
  for (const j of jobs) {
    const sid = cleanVal(j.externalRef) || (String(j.reference || '').startsWith('SB-') ? String(j.reference).slice(3) : '');
    const rec = bySurveyId.get(sid);
    if (!rec) continue;
    const data = {};
    if (isBlankEmail(j.clientEmail) && rec.email) data.clientEmail = rec.email;
    if (!j.clientHomeAddress && rec.correspondenceAddress) {
      data.clientHomeAddress = rec.correspondenceAddress;
      const hpc = extractUkPostcode(rec.correspondenceAddress);
      if (hpc && !j.clientHomePostcode) data.clientHomePostcode = hpc;
    }
    if (isBlankAddr(j.propertyAddress) && rec.address) {
      data.propertyAddress = rec.address;
      const pc = extractUkPostcode(rec.address);
      if (pc && (!j.postcode || j.postcode === 'N/A')) data.postcode = pc;
    }
    if (!j.uprn && rec.uprn) data.uprn = rec.uprn;
    if (j.bedrooms == null && rec.bedrooms != null) data.bedrooms = rec.bedrooms;
    if (!j.propertyLink && rec.propertyLink) data.propertyLink = rec.propertyLink;
    if (!j.tenure && rec.tenure) data.tenure = rec.tenure;
    if (!j.listedBuilding && rec.listedBuilding) data.listedBuilding = rec.listedBuilding;
    if (!j.estateAgentName && rec.accessName) data.estateAgentName = rec.accessName;
    if (!j.estateAgentPhone && rec.accessNumber) data.estateAgentPhone = rec.accessNumber;
    if (!j.estateAgentEmail && rec.accessEmail) data.estateAgentEmail = rec.accessEmail;
    if (!j.accessInstructions && rec.accessAddress) data.accessInstructions = rec.accessAddress;
    if (Object.keys(data).length > 0) jobsToUpdate.push({ job: j, rec, data });

    if (rec.notes.length > 0) {
      if (!jobNotesSetMap.has(j.id)) jobNotesSetMap.set(j.id, new Set());
      const existingSet = jobNotesSetMap.get(j.id);
      for (const n of rec.notes) {
        if (existingSet.has(n.text)) continue;
        pendingCallLogs.push({
          jobId: j.id,
          callerName: n.staff || 'SurveyBooker',
          handlerName: n.staff || 'SurveyBooker',
          direction: 'Inbound',
          summary: n.text,
        });
        existingSet.add(n.text);
      }
    }
  }
  console.log(`[backfill] jobs needing update: ${jobsToUpdate.length}, total queued notes: ${pendingCallLogs.length}`);
  jobsUpdated = await bulkUpdateRows(
    'jobs',
    [
      ['clientEmail', 'text', null],
      ['clientHomeAddress', 'text', 255],
      ['clientHomePostcode', 'text', 32],
      ['propertyAddress', 'text', null],
      ['postcode', 'text', null],
      ['uprn', 'text', 64],
      ['bedrooms', 'integer', null],
      ['propertyLink', 'text', null],
      ['tenure', 'text', 32],
      ['listedBuilding', 'text', 16],
      ['estateAgentName', 'text', 191],
      ['estateAgentPhone', 'text', 64],
      ['estateAgentEmail', 'text', 191],
      ['accessInstructions', 'text', null],
    ],
    jobsToUpdate.map(({ job, data }) => ({ id: job.id, data })),
    'jobs'
  );

  for (let i = 0; i < pendingCallLogs.length; i += 250) {
    const chunk = pendingCallLogs.slice(i, i + 250);
    const res = await prisma.callLog.createMany({ data: chunk }).catch(() => ({ count: 0 }));
    notesInserted += res.count || 0;
  }

  console.log(JSON.stringify({ mode: 'applied', filesScanned, rowsScanned, uniqueSurveys, leadsUpdated, jobsUpdated, notesInserted }, null, 2));
}

const apply = process.argv.includes('--apply');
runBackfill({ apply })
  .catch((err) => {
    console.error('Backfill failed:', err.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
