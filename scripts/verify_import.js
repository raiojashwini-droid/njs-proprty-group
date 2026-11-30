import 'dotenv/config';
import fs from 'fs';
import readline from 'readline';
import { pathToFileURL } from 'url';
import { prisma } from '../src/config/db.js';

/**
 * Compares SurveyBooker CSV export row count & sample externalRefs against NJS DB.
 */
export async function verifySurveyBookerImport(csvPath) {
  if (!csvPath || !fs.existsSync(csvPath)) {
    throw new Error(`CSV file not found: ${csvPath}`);
  }

  const rl = readline.createInterface({ input: fs.createReadStream(csvPath, 'utf8'), crlfDelay: Infinity });
  let header = null;
  let csvRows = 0;
  const sampleIds = [];

  for await (const raw of rl) {
    const line = raw.replace(/^\uFEFF/, '').trim();
    if (!line) continue;
    const cols = line.split(',').map((c) => c.replace(/^"|"$/g, '').trim());
    if (!header) {
      header = cols;
      continue;
    }
    csvRows += 1;
    if (sampleIds.length < 20 && cols[0]) {
      sampleIds.push(cols[0]);
    }
  }

  const [dbQuotes, dbJobs, dbLeads, dbContacts, dbProperties, dbCompanies] = await Promise.all([
    prisma.quote.count({ where: { externalSource: 'SurveyBooker' } }),
    prisma.job.count({ where: { externalSource: 'SurveyBooker' } }),
    prisma.lead.count({ where: { externalSource: 'SurveyBooker' } }),
    prisma.contact.count(),
    prisma.property.count(),
    prisma.company.count(),
  ]);

  const missingSampleRefs = [];
  for (const ref of sampleIds) {
    const found = await prisma.quote.findFirst({ where: { externalSource: 'SurveyBooker', externalRef: ref } });
    if (!found) missingSampleRefs.push(ref);
  }

  const countDiff = Math.abs(csvRows - dbQuotes);
  return {
    csvRows,
    dbCounts: { quotes: dbQuotes, jobs: dbJobs, leads: dbLeads, contacts: dbContacts, properties: dbProperties, companies: dbCompanies },
    countDiff,
    missingSampleRefs,
    passed: countDiff === 0 && missingSampleRefs.length === 0,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const fileArg = process.argv[2];
  verifySurveyBookerImport(fileArg)
    .then((res) => {
      console.log('[Verify Import]', JSON.stringify(res, null, 2));
      process.exit(res.passed ? 0 : 1);
    })
    .catch((err) => {
      console.error('[Verify Import Error]', err.message);
      process.exit(1);
    });
}
