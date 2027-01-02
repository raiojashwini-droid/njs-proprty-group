import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import PDFDocument from 'pdfkit';
import { prisma } from '../config/db.js';
import { saveDocumentBlob } from './documentBlobService.js';
import { ApiError } from '../utils/ApiError.js';
import { realPhoneOrEmpty } from '../utils/phoneNormalizer.js';
import { getCompanyConfig } from '../config/companyConfig.js';
import {
  STORAGE_ROOT,
  buildDocumentDownloadUrl,
  ensureDir,
  toRelativeStoragePath,
} from '../utils/fileStorage.js';
import {
  stripInternalReviewContent,
  parseContractPackSections,
} from './termsContractPackService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TEMPLATES_DIR = path.resolve(__dirname, '../templates/terms');

export const TERMS_TEMPLATE_CATALOG = [
  {
    templateId: 'level_2_and_3_2026',
    version: '2026-12',
    effectiveFrom: '2026-12-10',
    title: 'RICS Level 2 & Level 3 Survey Terms of Engagement (2026)',
    sourceDoc: 'level 2 and 3 - 2026.docx',
    file: 'level_2_and_3_2026.md',
  },
  {
    templateId: 'snagging_terms',
    version: '2026-12',
    effectiveFrom: '2026-12-10',
    title: 'Snagging Inspection Terms and Conditions',
    sourceDoc: 'SNAGGING TERMS AND CONDITIONS.docx',
    file: 'snagging_terms.md',
  },
  {
    templateId: 'terms_l2_l3_nov_2024',
    version: '2024-11',
    effectiveFrom: '2024-11-01',
    archived: true,
    title: 'RICS Level 2 / Level 3 Survey Terms of Engagement (Archived)',
    sourceDoc: 'TERMS OF ENGAGEMENT - L2_ L3 - NOV 2024.docx',
    file: 'terms_l2_l3_nov_2024.md',
  },
  {
    templateId: 'level_2_with_valuation',
    version: '2026-11',
    effectiveFrom: '2026-11-01',
    title: 'RICS Level 2 Home Survey with Valuation Terms of Engagement',
    sourceDoc: 'NJS_Level_2_With_Valuation_Terms.docx',
    file: 'level_2_with_valuation.md',
  },
  {
    templateId: 'level_2_and_valuation_07',
    version: '2026-11-10',
    effectiveFrom: '2026-11-10',
    title: 'RICS Level 2 and Valuation Terms (07)',
    sourceDoc: '07_Level_2_and_Valuation.docx',
    file: 'level_2_and_valuation_07.md',
  },
  {
    templateId: 'level_3_with_valuation',
    version: '2026-11-13',
    effectiveFrom: '2026-11-13',
    title: 'RICS Level 3 Building Survey with Valuation Terms of Engagement',
    sourceDoc: 'NJS_Level_3_With_Valuation_Terms.docx',
    file: 'level_3_with_valuation.md',
  },
  {
    templateId: 'rics_standard_valuation',
    version: '2026-11',
    effectiveFrom: '2026-11-01',
    title: 'RICS Standard Valuation Terms and Conditions',
    sourceDoc: 'RICS Standard Valuation Terms and Conditions.docx',
    file: 'rics_standard_valuation.md',
  },
  {
    templateId: 'damp_and_timber',
    version: '2026-11',
    effectiveFrom: '2026-11-01',
    title: 'Damp and Timber Survey Terms and Conditions',
    sourceDoc: 'Damp And Timber Survey T_Cs (1).docx',
    file: 'damp_and_timber.md',
  },
  {
    templateId: 'defect_report',
    version: '2026-11',
    effectiveFrom: '2026-11-01',
    title: 'Specific Defect Report Terms of Engagement',
    sourceDoc: 'Specific Defect Report Terms',
    file: 'defect_report.md',
  },
  {
    templateId: 'cpr_part_35_expert_witness',
    version: '2026-11',
    effectiveFrom: '2026-11-01',
    title: 'CPR Part 35 Expert Witness Mandate & Terms',
    sourceDoc: 'NJS_CPR_Part_35_Expert_Witness_Mandate.docx',
    file: 'cpr_part_35_expert_witness.md',
  },
  {
    templateId: 'survey_terms_google_docs',
    version: '2026-11',
    effectiveFrom: '2026-11-01',
    title: 'Survey Terms of Engagement (Google Docs)',
    sourceDoc: 'Survey Terms Of Engagement - Google Docs.html',
    file: 'terms_l2_l3_nov_2024.md',
  },
];

export const SERVICE_GROUPS = [
  { key: 'LEVEL_2_AND_3', label: 'Level 2 & Level 3 Home Surveys' },
  { key: 'LEVEL_2_VALUATION', label: 'Level 2 Home Survey with Valuation' },
  { key: 'LEVEL_3_VALUATION', label: 'Level 3 Building Survey with Valuation' },
  { key: 'VALUATION', label: 'RICS Standard / Red Book Valuation' },
  { key: 'DAMP_TIMBER', label: 'Damp & Timber Survey' },
  { key: 'SNAGGING', label: 'Snagging Inspection' },
  { key: 'DEFECT_SNAGGING', label: 'Specific Defect Report' },
  { key: 'EXPERT_WITNESS', label: 'CPR Part 35 Expert Witness' },
];

export const PROPOSED_SERVICE_MAPPING = {
  LEVEL_2_AND_3: 'level_2_and_3_2026',
  LEVEL_2_VALUATION: 'level_2_with_valuation',
  LEVEL_3_VALUATION: 'level_3_with_valuation',
  VALUATION: 'rics_standard_valuation',
  DAMP_TIMBER: 'damp_and_timber',
  SNAGGING: 'snagging_terms',
  DEFECT_SNAGGING: 'defect_report',
  EXPERT_WITNESS: 'cpr_part_35_expert_witness',
};

export function classifyServiceGroup(serviceType = '') {
  const lower = String(serviceType || '').toLowerCase();
  if (lower.includes('expert') || lower.includes('part 35') || lower.includes('cpr')) {
    return 'EXPERT_WITNESS';
  }
  if (lower.includes('damp') || lower.includes('timber')) {
    return 'DAMP_TIMBER';
  }
  if (lower.includes('snagging') || lower.includes('snag')) {
    return 'SNAGGING';
  }
  if (lower.includes('defect')) {
    return 'DEFECT_SNAGGING';
  }
  if (lower.includes('level 3') || lower.includes('building survey')) {
    return lower.includes('valuation') ? 'LEVEL_3_VALUATION' : 'LEVEL_2_AND_3';
  }
  if (lower.includes('level 2') || lower.includes('homebuyer')) {
    return lower.includes('valuation') ? 'LEVEL_2_VALUATION' : 'LEVEL_2_AND_3';
  }
  if (lower.includes('valuation') || lower.includes('red book')) {
    return 'VALUATION';
  }
  return 'LEVEL_2_AND_3';
}

export async function getTermsConfig() {
  let serviceMapping = { ...PROPOSED_SERVICE_MAPPING };
  let templateVersions = {};
  try {
    const rows = await prisma.systemSetting.findMany({
      where: { key: { in: ['terms_service_mapping', 'terms_template_versions'] } },
    });
    for (const r of rows) {
      if (r.key === 'terms_service_mapping' && r.value) {
        serviceMapping = { ...serviceMapping, ...JSON.parse(r.value) };
      }
      if (r.key === 'terms_template_versions' && r.value) {
        templateVersions = JSON.parse(r.value);
      }
    }
  } catch {
    // Fall back to proposed defaults if settings not yet seeded
  }
  return { serviceMapping, templateVersions };
}

export async function updateTermsConfig({ serviceMapping, templateVersions, userId = null, ipAddress = null }) {
  const ops = [];
  if (serviceMapping && typeof serviceMapping === 'object') {
    ops.push(
      prisma.systemSetting.upsert({
        where: { key: 'terms_service_mapping' },
        update: { value: JSON.stringify(serviceMapping) },
        create: { key: 'terms_service_mapping', value: JSON.stringify(serviceMapping), category: 'TERMS' },
      })
    );
  }
  if (templateVersions && typeof templateVersions === 'object') {
    ops.push(
      prisma.systemSetting.upsert({
        where: { key: 'terms_template_versions' },
        update: { value: JSON.stringify(templateVersions) },
        create: { key: 'terms_template_versions', value: JSON.stringify(templateVersions), category: 'TERMS' },
      })
    );
  }
  if (ops.length > 0) {
    await Promise.all(ops);
    await prisma.auditLog.create({
      data: {
        userId,
        action: 'TERMS_CONFIG_UPDATED',
        details: JSON.stringify({ serviceMapping, templateVersions }),
        ipAddress,
      },
    }).catch(() => { });
  }
  return getTermsConfig();
}

export const resolveTermsTemplate = (
  serviceType = '',
  explicitTemplateId = null,
  serviceMapping = PROPOSED_SERVICE_MAPPING,
  templateVersions = {}
) => {
  let base = null;
  if (explicitTemplateId) {
    base = TERMS_TEMPLATE_CATALOG.find((t) => t.templateId === explicitTemplateId);
  }
  if (!base) {
    const group = classifyServiceGroup(serviceType);
    const mappedId = serviceMapping[group] || PROPOSED_SERVICE_MAPPING[group];
    base = TERMS_TEMPLATE_CATALOG.find((t) => t.templateId === mappedId) || TERMS_TEMPLATE_CATALOG[0];
  }
  const verOverride = templateVersions[base.templateId];
  return {
    ...base,
    version: verOverride?.templateVersion || base.version,
    effectiveFrom: verOverride?.effectiveFrom || base.effectiveFrom,
  };
};

export function getMissingFieldsForTemplate(rawBody = '', company = {}) {
  const missingFields = [];
  if (company.vatStatus === 'REGISTERED') {
    if (!company.vatNumber) {
      missingFields.push('vat_number (required when VAT status is REGISTERED)');
    }
  } else if (company.vatStatus !== 'NOT_REGISTERED') {
    missingFields.push('vat_status (confirm in Admin Settings)');
  }
  if (String(rawBody).includes('[Confirm firm RICS registration number]') && !company.ricsFirmNumber) {
    missingFields.push('rics_firm_number (required by this template)');
  }
  return missingFields;
}

// A placeholder saved in Settings (all digits zero) must never be printed on a contract
const isRealVatNumber = (vatNumber) => /[1-9]/.test(String(vatNumber || ''));

const cleanPropertyAddress = (job) => {
  const address = [job?.propertyAddress, job?.postcode]
    .map((part) => String(part || '').trim())
    .filter((part) => part && !/^(n\/a|subject property(,\s*n\/a)?)$/i.test(part))
    .join(', ');
  return address || 'To be confirmed';
};

/**
 * The quotation the contract is based on: the accepted one, otherwise the latest one sent.
 * Quotes sent before the job existed are linked through the lead only.
 */
export async function findAgreedQuote(job) {
  if (!job?.id) return null;
  const quotes = await prisma.quote.findMany({
    where: {
      deletedAt: null,
      status: { in: ['ACCEPTED', 'SENT'] },
      OR: [{ jobId: job.id }, ...(job.leadId ? [{ jobId: null, leadId: job.leadId }] : [])],
    },
    orderBy: { createdAt: 'desc' },
  });
  return quotes.find((q) => q.status === 'ACCEPTED') || quotes[0] || null;
}

// Every real template is several thousand characters; older records hold only a one-line stub
const MIN_TERMS_LENGTH = 1000;
export const isPlaceholderTermsContent = (content) =>
  String(content || '')
    .replace(/^={10,}[\s\S]*?={10,}\s*/m, '')
    .split('--- CUSTOMER-SUPPLIED DETAILS AT SIGNING ---')[0]
    .trim().length < MIN_TERMS_LENGTH;

/**
 * Replaces a one-line stub on an unsigned agreement with the full terms for its service.
 * Signed agreements are never altered.
 */
export async function ensureFullTermsContent(term) {
  if (!term || term.signed || !term.jobId || !isPlaceholderTermsContent(term.content)) return term;

  const job = await prisma.job.findUnique({ where: { id: term.jobId } });
  if (!job) return term;
  const rendered = await renderTermsFromTemplate({
    serviceType: job.serviceType,
    job,
    quote: await findAgreedQuote(job),
    preferApproved: true,
  });
  if (isPlaceholderTermsContent(rendered.renderedContent)) return term;

  const data = {
    content: rendered.renderedContent,
    documentTitle: rendered.documentTitle,
    templateId: rendered.templateId,
    templateVersion: rendered.templateVersion,
  };
  const { count } = await prisma.term.updateMany({ where: { id: term.id, signed: false }, data });
  return count > 0 ? { ...term, ...data } : term;
}

export const renderTermsFromTemplate = async ({
  serviceType = '',
  templateId = null,
  job = {},
  quote = null,
  surveyorName = null,
  customerSupplied = {},
  strict = false,
  preferApproved = false,
} = {}) => {
  const [{ serviceMapping, templateVersions }, company] = await Promise.all([
    getTermsConfig(),
    getCompanyConfig(),
  ]);

  const tmpl = resolveTermsTemplate(
    serviceType || job?.serviceType,
    templateId,
    serviceMapping,
    templateVersions
  );

  // Prefer DB-imported template version when available
  let dbVersion = null;
  try {
    if (preferApproved) {
      dbVersion = await prisma.termsTemplateVersion.findFirst({
        where: { templateId: tmpl.templateId, status: 'APPROVED' },
        orderBy: { versionNumber: 'desc' },
      });
    }
    if (!dbVersion) {
      dbVersion = await prisma.termsTemplateVersion.findFirst({
        where: { templateId: tmpl.templateId },
        orderBy: { versionNumber: 'desc' },
      });
    }
  } catch {
    dbVersion = null;
  }

  const filePath = path.join(TEMPLATES_DIR, tmpl.file);
  const rawLoaded = dbVersion?.contentText || (fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '');
  const rawBody = stripInternalReviewContent(rawLoaded);

  const missingFields = getMissingFieldsForTemplate(rawBody, company);

  let vatText = 'VAT status not confirmed';
  if (company.vatStatus === 'REGISTERED') {
    vatText = 'VAT at 20% included';
  } else if (company.vatStatus === 'NOT_REGISTERED') {
    vatText = 'VAT: not registered';
  }

  const clientName = (customerSupplied.clientName || job?.clientName || 'Client').trim();
  const secondClientName = (customerSupplied.secondCustomerName || 'None').trim();
  const clientEmail = (job?.clientEmail || '').trim();
  const clientPhone = (customerSupplied.customerPhone || realPhoneOrEmpty(job?.clientPhone) || 'To be confirmed at signing').trim();
  const propertyAddress = cleanPropertyAddress(job);
  const correspondenceAddress = (customerSupplied.correspondenceAddress || propertyAddress).trim();
  const jobRef = job?.reference || 'NJS-PENDING';
  const resolvedService = serviceType || job?.serviceType || tmpl.title;
  const resolvedSurveyor = surveyorName || job?.surveyor?.name || 'Assigned Surveyor';
  const totalAmount = quote?.totalAmount ?? job?.quotes?.[0]?.totalAmount ?? null;
  const feeNumericStr =
    totalAmount !== null && totalAmount !== undefined
      ? Number(totalAmount).toFixed(2)
      : 'As per issued quotation';
  const feeDisplay =
    totalAmount !== null && totalAmount !== undefined
      ? `£${Number(totalAmount).toFixed(2)}`
      : 'As per issued quotation';
  const hasAmount = totalAmount !== null && totalAmount !== undefined && !Number.isNaN(Number(totalAmount));
  const totalNum = hasAmount ? Number(totalAmount) : null;
  const vatNum = hasAmount
    ? quote?.vatAmount !== null && quote?.vatAmount !== undefined
      ? Number(quote.vatAmount)
      : company.vatStatus === 'REGISTERED'
        ? Number((totalNum - totalNum / 1.2).toFixed(2))
        : 0
    : null;
  const netNum = hasAmount
    ? quote?.baseFee !== null && quote?.baseFee !== undefined
      ? Number(quote.baseFee)
      : Number((totalNum - vatNum).toFixed(2))
    : null;
  const netFeeDisplay = netNum !== null ? `£${netNum.toFixed(2)}` : 'As per issued quotation';
  const vatFeeDisplay = vatNum !== null ? `£${vatNum.toFixed(2)}` : 'As per issued quotation';
  const agentSummary =
    [job?.estateAgentName, job?.estateAgentPhone, job?.estateAgentEmail].filter(Boolean).join(', ') ||
    customerSupplied.vendorAgentDetails ||
    '';
  const keyholderSummary = [job?.keyholderName, job?.keyholderPhone, job?.keyholderEmail].filter(Boolean).join(', ');
  const vendorSummary = [job?.vendorName, job?.vendorPhone].filter(Boolean).join(', ');
  const accessDetails =
    [
      agentSummary ? `Agent: ${agentSummary}` : null,
      keyholderSummary ? `Keyholder: ${keyholderSummary}` : null,
      vendorSummary ? `Vendor: ${vendorSummary}` : null,
      job?.accessArrangement,
      job?.accessInstructions,
      job?.keyCollectionDetails,
      job?.clientAccessNote,
    ]
      .filter(Boolean)
      .join(' — ') || 'To be confirmed with agent/vendor';
  const rawPrice = job?.purchasePrice
    ? Number(job.purchasePrice).toLocaleString('en-GB')
    : customerSupplied.purchasePrice
      ? String(customerSupplied.purchasePrice).replace(/^£/, '').trim()
      : '';
  const purchasePrice = rawPrice || 'Not disclosed';
  const resolvedPropertyLink = job?.propertyLink || customerSupplied.propertyLink || 'N/A';
  const resolvedConcerns =
    customerSupplied.clientConcerns ||
    customerSupplied.specificConcerns ||
    'Residential property inspection / valuation';
  const inspectionDate = job?.scheduledDate
    ? new Date(job.scheduledDate).toLocaleDateString('en-GB')
    : 'to be agreed';
  const reportDate = job?.reportTargetDate
    ? new Date(job.reportTargetDate).toLocaleDateString('en-GB')
    : 'Within 5 working days of inspection';
  const currentDateStr = new Date().toLocaleDateString('en-GB');

  // 1. Replace SurveyBooker [[t|...]] merge fields
  let body = rawBody
    .replace(/\[\[t\|[^\]]*id:customer_name[^\]]*\]\]/gi, clientName)
    .replace(/\[\[t\|[^\]]*id:second_customer_name[^\]]*\]\]/gi, secondClientName)
    .replace(/\[\[t\|[^\]]*id:correspondence_address[^\]]*\]\]/gi, correspondenceAddress)
    .replace(/\[\[t\|[^\]]*id:customer_number[^\]]*\]\]/gi, clientPhone)
    .replace(/\[\[t\|[^\]]*id:customer_email[^\]]*\]\]/gi, clientEmail)
    .replace(/\[\[t\|[^\]]*id:property_address[^\]]*\]\]/gi, propertyAddress)
    .replace(/\[\[t\|[^\]]*id:purchase_price[^\]]*\]\]/gi, purchasePrice)
    .replace(/\[\[t\|[^\]]*id:property_link[^\]]*\]\]/gi, resolvedPropertyLink)
    .replace(/\[\[t\|[^\]]*id:access_details[^\]]*\]\]/gi, accessDetails)
    .replace(/\[\[t\|[^\]]*id:survey_purpose[^\]]*\]\]/gi, resolvedConcerns)
    .replace(/\[\[t\|[^\]]*id:survey_type[^\]]*\]\]/gi, resolvedService)
    .replace(/\[\[t\|[^\]]*id:total_quote[^\]]*\]\]/gi, feeNumericStr)
    .replace(/\[\[s\|1\|[^\]]*\]\]/gi, customerSupplied.signatureText || 'Electronic acceptance (signed by Client)')
    .replace(
      /\[\[s\|2\|[^\]]*\]\]/gi,
      secondClientName && secondClientName !== 'None'
        ? 'Electronic acceptance (signed by Additional Client)'
        : 'N/A'
    )
    .replace(/\[\[d\|1\|[^\]]*\]\]/gi, currentDateStr)
    .replace(
      /\[\[d\|2\|[^\]]*\]\]/gi,
      secondClientName && secondClientName !== 'None' ? currentDateStr : 'N/A'
    );

  // Check for any unmapped [[t|...]] merge tags
  const unmappedSb = body.match(/\[\[t\|[^\]]+\]\]/gi);
  if (unmappedSb) {
    for (const tag of [...new Set(unmappedSb)]) {
      missingFields.push(`Unmapped merge tag: ${tag}`);
    }
  }

  // 2. Replace context-labeled [Complete here] fields before generic bracket fallback
  const labeledCompleteReplacements = [
    [/(Full Name\s+)\[Complete here\](\s+)\[Complete here\]/gi, `$1${clientName}$2${secondClientName}`],
    [/(Full Name\s+)\[Complete here\]/gi, `$1${clientName}`],
    [/(\bAddress\s+)\[Complete here\]/gi, `$1${correspondenceAddress}`],
    [/(Telephone\s+)\[Complete here\]/gi, `$1${clientPhone}`],
    [/(Email\s+)\[Complete here\]/gi, `$1${clientEmail || 'N/A'}`],
    [/(Address of the property to be surveyed:\s+)\[Complete here\]/gi, `$1${propertyAddress}`],
    [/(Purchase price\s+)£\[Complete here\]/gi, `$1£${purchasePrice}`],
    [/(Rightmove\/ zoopla\/ property details link\s+)\[Complete here\]/gi, `$1${resolvedPropertyLink}`],
    [/(Estate Agent, Address, Email and telephone number:\s+)\[Complete here\]/gi, `$1${accessDetails}`],
    [/(Purpose of Survey:\s*\(issues\/\s*concerns\)[\s\S]{0,120}?)\[Complete here\]/gi, `$1${resolvedConcerns}`],
    [/(PRINT NAME:\s*)\[Complete here\]/gi, `$1${clientName}`],
    [/(ADD[’']L\. CLIENT NAME:\s*)\[Complete here\]/gi, `$1${secondClientName}`],
    [/(Fees and regulatory monitoring[\s\S]*?\.)\s+\[Complete here\]\s+\[Complete here\]/gi, '$1'],
    [/(Correspondence Address:\s+)\[Complete here\]/gi, `$1${correspondenceAddress}`],
    [/(Job Reference:\s*)\[Complete here\]/gi, `$1${jobRef}`],
    [/(Survey Address:\s*)\[Complete here\]/gi, `$1${propertyAddress}`],
    [/(Client Name:\s+)\[Complete here\]/gi, `$1${clientName}`],
    [/(Additional Client:\s+)\[Complete here\]/gi, `$1${secondClientName}`],
    [
      /(Signature:\s+)\[Complete here\](\s+Signature:\s+)\[Complete here\]/gi,
      `$1${clientName} (Electronic signature on execution)$2${secondClientName && secondClientName !== 'None'
        ? `${secondClientName} (Electronic signature on execution)`
        : 'N/A'
      }`,
    ],
    [/(Signature:\s+)\[Complete here\]/gi, `$1${clientName} (Electronic signature on execution)`],
    [
      /(Date:\s*)\[Complete here\](\s+Date:\s*)\[Complete here\]/gi,
      `$1${currentDateStr}$2${secondClientName && secondClientName !== 'None' ? currentDateStr : 'N/A'}`,
    ],
    [/(Date:\s*)\[Complete here\]/gi, `$1${currentDateStr}`],
  ];

  for (const [rx, val] of labeledCompleteReplacements) {
    body = body.replace(rx, val);
  }

  if (customerSupplied.clientConcerns || customerSupplied.specificConcerns) {
    body = body.replace(/e\.g:\s*cracks to brickwork,\s*damp,\s*roof tiles slipping,\s*etc\.?/gi, '').replace(/\n{3,}/g, '\n\n');
  }

  // 3. Replace bracket placeholders [...]
  const bracketMap = [
    [/\[Confirm firm RICS registration number\]/gi, company.ricsFirmNumber || '[Confirm firm RICS registration number]'],
    [
      /\[VAT number or not registered\]/gi,
      company.vatStatus === 'REGISTERED'
        ? isRealVatNumber(company.vatNumber) ? company.vatNumber : 'To be confirmed'
        : company.vatStatus === 'NOT_REGISTERED'
          ? 'Not VAT registered'
          : '[VAT number or not registered]',
    ],
    [/\[Client 1\]/gi, clientName],
    [/\[Client 2 or additional clients\]/gi, secondClientName],
    [/\[None or names\]/gi, secondClientName],
    [/\[Address and postcode\]/gi, correspondenceAddress],
    [/\[Full address and postcode\]/gi, propertyAddress],
    [/\[Property address\]/gi, propertyAddress],
    [/\[Confirm address, title extent, included land and outbuildings\]/gi, propertyAddress],
    [/\[Reference\]/gi, jobRef],
    [/\[Order reference\]/gi, jobRef],
    [/\[service\]/gi, resolvedService],
    [/£\[Total fee\]/gi, feeDisplay],
    [/\[Total fee\]/gi, feeDisplay],
    [
      /Survey £\[\s*\];\s*valuation and reinstatement £\[\s*\];\s*net total £\[\s*\]/gi,
      `Combined net total ${netFeeDisplay} (survey & valuation allocation per Order)`,
    ],
    [/VAT £\[\s*\];\s*total £\[\s*\]/gi, `VAT ${vatFeeDisplay}; total ${feeDisplay}`],
    [/\[Date\]/g, inspectionDate],
    [/\[date\]/g, currentDateStr],
    [/\[Confirm exact date before report issue\]/gi, reportDate],
    [/\[Complete here\]/gi, `${jobRef} — ${resolvedService}`],
    [/\[Complete\]/gi, `${jobRef} — ${clientName}`],
    [/\[complete\]/gi, `${jobRef}`],
    [/\[Full name, verified RICS designation and membership number\]/gi, resolvedSurveyor],
    [/\[Name, qualifications, RICS number and contact details\]/gi, resolvedSurveyor],
    [/\[Name, RICS designation and number, Registered Valuer status, contact\]/gi, resolvedSurveyor],
    [/\[Owner or agent name, telephone and email; keys and permissions\]/gi, accessDetails],
    [/\[Consumer or business\]/gi, 'Consumer'],
    [/\[only if sent on paper\]/gi, 'Electronic acceptance'],
    [/\[\s\]/g, jobRef],
  ];

  for (const [rx, val] of bracketMap) {
    body = body.replace(rx, val);
  }

  // Resolve remaining descriptive prompt brackets in CPR Part 35 / 07 template so customer never sees raw [...]
  if (!missingFields.includes('rics_firm_number (required by this template)')) {
    body = body.replace(/\[([^\]]{2,140})\]/g, (full, inner) => {
      if (inner.includes('Confirm firm RICS') || inner.includes('VAT number or not registered')) {
        return full;
      }
      return 'As specified in Order / written instruction';
    });
  }

  const vars = {
    CLIENT_NAME: clientName,
    CLIENT_EMAIL: clientEmail,
    CLIENT_PHONE: clientPhone,
    PROPERTY_ADDRESS: propertyAddress,
    JOB_REFERENCE: jobRef,
    SERVICE_TYPE: resolvedService,
    SURVEYOR_NAME: resolvedSurveyor,
    FEE_TOTAL: feeDisplay,
    VAT_TEXT: vatText,
    COMPANY_PHONE: company.phoneMain,
    VAT_NUMBER: isRealVatNumber(company.vatNumber) ? company.vatNumber : vatText,
    TEMPLATE_ID: tmpl.templateId,
    TEMPLATE_VERSION: tmpl.version,
  };

  body = body.replace(/\{\{\s*([A-Z0-9_]+)\s*\}\}/g, (_, key) =>
    vars[key] !== undefined ? String(vars[key]) : 'N/A'
  );

  if (strict && missingFields.length > 0) {
    throw ApiError.badRequest(
      `Cannot send terms: missing or unresolved fields: ${missingFields.join(', ')}`
    );
  }

  const particularsHeader = [
    '====================================================================',
    `SURVEY ENGAGEMENT ORDER SUMMARY (Ref: ${jobRef})`,
    `Company: ${company.companyLegalName} (Company No. ${company.companyNumber})`,
    `Registered Office: ${company.registeredOfficeAddress}`,
    ...(company.ricsFirmNumber ? [`RICS Firm Registration No: ${company.ricsFirmNumber}`] : []),
    `Client: ${clientName}${clientEmail ? ` <${clientEmail}>` : ''}`,
    `Client Phone: ${clientPhone}`,
    `Property: ${propertyAddress}`,
    `Access Details: ${accessDetails}`,
    `Service: ${resolvedService}`,
    `Agreed Fee: ${feeDisplay} (${vatText})`,
    `VAT: ${vatText}${company.vatStatus === 'REGISTERED' && isRealVatNumber(company.vatNumber) ? ` (VAT No: ${company.vatNumber})` : ''}`,
    `Inspection Date: ${inspectionDate}`,
    `Assigned Surveyor: ${resolvedSurveyor}`,
    '====================================================================',
    '',
  ].join('\n');

  const renderedContent = `${particularsHeader}${body.trim()}\n`;

  return {
    templateId: tmpl.templateId,
    templateVersion: tmpl.version,
    effectiveFrom: tmpl.effectiveFrom,
    documentTitle: tmpl.title,
    renderedContent,
    missingFields,
    canSend: missingFields.length === 0,
    vatText,
  };
};

export const generateAndStoreSignedTermsPdf = async ({
  term,
  job: suppliedJob,
  uploadedById = null,
  customerSupplied = {},
}) => {
  const docsDir = path.join(STORAGE_ROOT, 'documents');
  ensureDir(docsDir);

  const filename = `${crypto.randomUUID()}.pdf`;
  const absPath = path.join(docsDir, filename);

  const company = await getCompanyConfig().catch(() => ({
    companyLegalName: 'NJS Property Group Ltd',
    registeredOfficeAddress: 'The Belmont, Belmont Road, Uxbridge, UB8 1HE',
    phoneMain: '0333 305 2777',
    phoneMobile: '07444918809',
    emailInfo: 'info@njspropertygroup.com',
    vatStatus: 'NOT_REGISTERED',
    vatNumber: '',
  }));

  // Callers pass differing subsets of the job, so read the full, current record
  const jobId = suppliedJob?.id || term?.jobId;
  const freshJob = jobId
    ? await prisma.job.findUnique({ where: { id: jobId } }).catch(() => null)
    : null;
  const job = freshJob ? { ...suppliedJob, ...freshJob } : suppliedJob;

  const [agreedQuote, agreedInvoice] = job?.id
    ? await Promise.all([
        findAgreedQuote(job).catch(() => null),
        prisma.invoice
          .findFirst({ where: { jobId: job.id, status: { not: 'CANCELLED' } }, orderBy: { createdAt: 'desc' } })
          .catch(() => null),
      ])
    : [null, null];

  const docxLogoDarkPath = path.resolve(__dirname, '../../public/images/terms/image2.png');
  const docxBannerPath = path.resolve(__dirname, '../../public/images/terms/image4.png');
  const docxRicsBadgePath = path.resolve(__dirname, '../../public/images/terms/image1.png');
  const fallbackLogoPath = path.resolve(__dirname, '../../public/images/njs-official-logo.png');
  const logoPath = fs.existsSync(docxLogoDarkPath) ? docxLogoDarkPath : fallbackLogoPath;
  const hasLogo = fs.existsSync(logoPath);
  const hasBanner = fs.existsSync(docxBannerPath);
  const hasRicsBadge = fs.existsSync(docxRicsBadgePath);

  const clientName = term?.clientName || job?.clientName || 'Client';
  const secondClientName = String(
    customerSupplied?.secondCustomerName || customerSupplied?.secondClientName || ''
  ).trim();
  const fullClientDisplay = secondClientName && secondClientName.toLowerCase() !== 'none' && secondClientName.toLowerCase() !== 'n/a'
    ? `${clientName}\n${secondClientName}`
    : clientName;
  const clientAddress =
    customerSupplied?.correspondenceAddress ||
    job?.clientHomeAddress ||
    cleanPropertyAddress(job);
  const clientPhone = customerSupplied?.customerPhone || realPhoneOrEmpty(job?.clientPhone);
  const clientEmail = term?.clientEmail || job?.clientEmail || '';
  const propertyAddress = cleanPropertyAddress(job);
  const rawPrice = job?.purchasePrice
    ? Number(job.purchasePrice).toLocaleString('en-GB')
    : customerSupplied?.purchasePrice
      ? String(customerSupplied.purchasePrice).replace(/^£/, '').trim()
      : '';
  const purchasePriceText = rawPrice ? `£${rawPrice}` : '£';
  const propertyLinkText = job?.propertyLink || customerSupplied?.propertyLink || '';
  const agentDetailsText =
    [job?.estateAgentName, job?.estateAgentPhone, job?.estateAgentEmail].filter(Boolean).join(', ') ||
    customerSupplied?.vendorAgentDetails ||
    '';
  const surveyDateText = job?.inspectionDate
    ? new Date(job.inspectionDate).toLocaleDateString('en-GB')
    : 'To be agreed with estate agent or vendor of the property to be surveyed';
  const surveyPurposeText =
    customerSupplied?.clientConcerns ||
    customerSupplied?.specificConcerns ||
    '';
  const surveyTypeText = job?.serviceType || term?.documentTitle || 'RICS Property Survey';
  const totalAmount =
    [agreedQuote?.totalAmount, agreedInvoice?.total, job?.quotes?.[0]?.totalAmount].find((v) => Number(v) > 0) ?? null;
  const feeText = totalAmount != null ? `£${Number(totalAmount).toFixed(2)}` : 'As per issued quotation';
  const vatText =
    company.vatStatus === 'REGISTERED'
      ? isRealVatNumber(company.vatNumber) ? company.vatNumber : 'To be confirmed'
      : 'N/A';

  await new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 45, size: 'A4' });
    const stream = fs.createWriteStream(absPath);
    stream.on('finish', resolve);
    stream.on('error', reject);
    doc.on('error', reject);

    doc.pipe(stream);

    const drawTableRow = (x, y, cols, minHeight = 24) => {
      const padX = 6;
      const padY = 5;
      let rowH = minHeight;
      for (const col of cols) {
        doc.font(col.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(col.fontSize || 8.5);
        const h = doc.heightOfString(String(col.text ?? ''), { width: col.w - padX * 2 }) + padY * 2;
        if (h > rowH) rowH = h;
      }
      let curX = x;
      for (const col of cols) {
        doc.rect(curX, y, col.w, rowH).strokeColor('#334155').lineWidth(0.7).stroke();
        doc
          .font(col.bold ? 'Helvetica-Bold' : 'Helvetica')
          .fontSize(col.fontSize || 8.5)
          .fillColor('#0f172a')
          .text(String(col.text ?? ''), curX + padX, y + padY, {
            width: col.w - padX * 2,
            align: col.align || 'left',
          });
        curX += col.w;
      }
      return y + rowH;
    };

    // ================= PAGE 1: SURVEY ORDER FORM =================
    if (hasLogo) {
      try {
        doc.image(logoPath, 425, 32, { width: 120 });
      } catch {
        // ignore logo failure
      }
    }

    doc.font('Helvetica-Bold').fontSize(12).fillColor('#0f172a').text('SURVEY ORDER FORM', 45, 44, {
      width: 365,
      align: 'center',
    });
    doc.font('Helvetica-Oblique').fontSize(8.5).fillColor('#1e293b').text(
      `This is an Order by you for the provision of the survey described in this Order.\n${company.companyLegalName || 'NJS Property Group Ltd'} agrees to supply the service specified in this Order, subject to these Terms and Conditions. NJS is your contracting supplier and remains responsible for delegated work. The contract begins when NJS confirms acceptance in writing.`,
      45,
      66,
      { width: 365, lineGap: 1.5 }
    );

    let y = 132;
    doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#0f172a').text(
      `Please send this attached form via email to ${company.emailInfo || 'info@njspropertygroup.com'}, alternatively you may send these details in an email.`,
      45,
      y,
      { width: 505, align: 'center', underline: true }
    );
    y += 22;

    // Table 1: Client(s)
    const tblW = 505;
    const lblW = 115;
    y = drawTableRow(45, y, [{ w: tblW, text: 'Client(s):', bold: true, fontSize: 9 }], 20);
    y = drawTableRow(45, y, [
      { w: lblW, text: 'Full Name', bold: false },
      { w: tblW - lblW, text: fullClientDisplay, bold: false },
    ], 24);
    y = drawTableRow(45, y, [
      { w: lblW, text: 'Address', bold: false },
      { w: tblW - lblW, text: clientAddress, bold: false },
    ], 26);
    y = drawTableRow(45, y, [
      { w: lblW, text: 'Telephone', bold: false },
      { w: 165, text: clientPhone, bold: false },
      { w: 45, text: 'Email', bold: false },
      { w: tblW - lblW - 165 - 45, text: clientEmail, bold: false },
    ], 24);

    y += 12;

    // Table 2: Company Principal Surveyor
    y = drawTableRow(45, y, [{ w: tblW, text: 'Company Principal Surveyor:', bold: true, fontSize: 9 }], 20);
    y = drawTableRow(45, y, [
      { w: lblW, text: 'Name', bold: false },
      { w: tblW - lblW, text: job?.surveyor?.name || 'Natasha Shergill or as ASSIGNED', bold: false },
    ], 20);
    y = drawTableRow(45, y, [
      { w: lblW, text: 'Company / Trading name', bold: false },
      { w: tblW - lblW, text: company.companyLegalName || 'NJS Property Group Ltd', bold: false },
    ], 20);
    y = drawTableRow(45, y, [
      { w: lblW, text: 'Address', bold: false },
      { w: tblW - lblW, text: company.registeredOfficeAddress || 'The Belmont, Belmont Road, Uxbridge, UB8 1HE', bold: false },
    ], 20);
    y = drawTableRow(45, y, [
      { w: lblW, text: 'Telephone', bold: false },
      { w: 165, text: company.phoneMobile || company.phoneMain || '07444918809', bold: false },
      { w: 45, text: 'Email', bold: false },
      { w: tblW - lblW - 165 - 45, text: company.emailInfo || 'info@njspropertygroup.com', bold: false },
    ], 22);
    y = drawTableRow(45, y, [
      { w: lblW, text: 'VAT no (if applicable)', bold: false },
      { w: tblW - lblW, text: vatText, bold: false },
    ], 20);

    y += 12;

    // Table 3: Property & Survey Details
    y = drawTableRow(45, y, [
      { w: lblW, text: 'Address of the property to be surveyed:', bold: true },
      { w: tblW - lblW, text: propertyAddress, bold: false },
    ], 30);
    y = drawTableRow(45, y, [
      { w: lblW, text: 'Purchase price', bold: true },
      { w: tblW - lblW, text: purchasePriceText, bold: false },
    ], 22);
    y = drawTableRow(45, y, [
      { w: lblW, text: 'Rightmove / zoopla / property details link', bold: true },
      { w: tblW - lblW, text: propertyLinkText, bold: false },
    ], 28);
    y = drawTableRow(45, y, [
      { w: lblW, text: 'Vendor OR Estate Agent, Address, Email and telephone number:', bold: true },
      { w: tblW - lblW, text: agentDetailsText, bold: false },
    ], 42);
    y = drawTableRow(45, y, [
      { w: lblW, text: 'Date of Survey:', bold: true },
      { w: tblW - lblW, text: surveyDateText, bold: false },
    ], 22);
    y = drawTableRow(45, y, [
      { w: lblW, text: 'Purpose of Survey: (issues/concerns) e.g: cracks to brickwork, damp, roof tiles slipping, etc', bold: true },
      { w: tblW - lblW, text: surveyPurposeText, bold: false },
    ], 48);

    y += 12;

    y = drawTableRow(45, y, [
      { w: lblW, text: 'Type of Survey', bold: true },
      { w: tblW - lblW, text: surveyTypeText, bold: false },
    ], 22);
    drawTableRow(45, y, [
      { w: lblW, text: 'Fee for Survey including VAT', bold: true },
      { w: tblW - lblW, text: feeText, bold: false },
    ], 22);

    // ================= PAGE 2: CONFIRMATIONS, SIGNATURE & PAYMENT =================
    doc.addPage();
    doc.font('Helvetica-Bold').fontSize(9.5).fillColor('#0f172a').text('YOU CONFIRM THAT:', 45, 50);
    doc.moveDown(0.7);
    doc.font('Helvetica-Bold').fontSize(9).text(
      '•  YOU HAVE READ AND UNDERSTOOD THIS ORDER AND OUR TERMS AND CONDITIONS.',
      55,
      doc.y,
      { width: 495, underline: true }
    );
    doc.moveDown(0.6);
    const earlyMark = term?.earlyStartRequested ? 'X' : ' ';
    doc.font('Helvetica-Bold').fontSize(9).text(
      `•  YOU UNDERSTAND THE SCOPE OF THE REPORT AND ITS LIMITATIONS. Optional early start: [ ${earlyMark} ] I expressly request work during my 14-day cancellation period. I understand that cancellation may require lawful proportionate payment and acknowledge that this right ends only on full performance of the contracted service. Leave unticked to start after that period.`,
      55,
      doc.y,
      { width: 495, underline: true, lineGap: 2 }
    );

    doc.moveDown(1.5);
    doc.font('Helvetica').fontSize(9).text(
      'If you wish to accept this Order and our Terms and Conditions, please do the following:',
      45,
      doc.y
    );
    doc.moveDown(0.8);
    doc.font('Helvetica-Bold').fontSize(9).text('SIGN BELOW:', 45, doc.y);
    doc.moveDown(1.2);

    const sigTopY = doc.y;
    doc.font('Helvetica').fontSize(9).text(`PRINT NAME: ${clientName}`, 52, sigTopY, { width: 230 });
    doc.text(
      `ADD'L. CLIENT NAME: ${secondClientName && secondClientName.toLowerCase() !== 'none' ? secondClientName : 'N/A'}`,
      310,
      sigTopY,
      { width: 235 }
    );

    const sigLineY = sigTopY + 34;
    doc.text('SIGN:', 52, sigLineY);
    const sig = String(term?.signatureData || '');
    if (sig.startsWith('data:image/') && sig.includes('base64,')) {
      try {
        const b64 = sig.split('base64,')[1];
        const imgBuf = Buffer.from(b64, 'base64');
        doc.image(imgBuf, 88, sigLineY - 10, { fit: [150, 42] });
      } catch {
        doc.font('Helvetica-Bold').text(clientName, 88, sigLineY);
      }
    } else {
      doc.font('Helvetica-Bold').text(sig || clientName, 88, sigLineY);
    }

    doc.font('Helvetica').text(
      `SIGN: ${secondClientName && secondClientName.toLowerCase() !== 'none' && secondClientName.toLowerCase() !== 'n/a' ? secondClientName : 'N/A'}`,
      310,
      sigLineY
    );

    const bankY = sigLineY + 62;
    doc.font('Helvetica-Bold').fontSize(9).text(
      'UPON SIGNING DOCUMENT, PAYMENT OF AMOUNT AGREED ABOVE TO BE TRANSFERRED TO:',
      45,
      bankY,
      { underline: true }
    );
    doc.moveDown(0.8);
    doc.font('Helvetica-Bold').fontSize(9.5).text(String(company.companyLegalName || 'NJS PROPERTY GROUP LTD').toUpperCase(), 45);
    doc.moveDown(0.4);
    doc.text('SORT CODE: 23-05-80', 45);
    doc.moveDown(0.4);
    doc.text('ACCOUNT NUMBER: 46452283', 45);
    doc.moveDown(0.4);
    doc.text(`REF: ${clientName.toUpperCase()}`, 45);

    // ================= PAGE 3+: STANDARD TERMS OF ENGAGEMENT =================
    doc.addPage();
    let termsTitleY = 85;
    if (hasBanner) {
      try {
        const banner = doc.openImage(docxBannerPath);
        doc.image(banner, 45, 28, { width: 505 });
        // Title starts below the logos, whatever the banner height
        termsTitleY = 28 + (505 * banner.height) / banner.width + 14;
      } catch {
        // ignore
      }
    } else if (hasLogo) {
      try {
        doc.image(logoPath, 435, 30, { width: 110 });
      } catch {
        // ignore
      }
    }
    doc.font('Helvetica-Bold').fontSize(11).fillColor('#0f172a').text(
      `${String(company.companyLegalName || 'NJS PROPERTY GROUP LTD').toUpperCase()} STANDARD TERMS OF ENGAGEMENT`,
      45,
      termsTitleY,
      { width: 505, align: 'center' }
    );
    doc.moveDown(0.8);

    let cleanedContent = stripInternalReviewContent(String(term.content || ''))
      .replace(/^={10,}[\s\S]*?={10,}\s*/m, '')
      .trim();
    const stdIdx = cleanedContent.search(/^[ \t]*(?:NJS PROPERTY GROUP LTD\s+)?STANDARD TERMS OF ENGAGEMENT[ \t]*$/im);
    if (stdIdx !== -1) {
      cleanedContent = cleanedContent
        .slice(stdIdx)
        .replace(/^\s*(?:NJS PROPERTY GROUP LTD\s+)?STANDARD TERMS OF ENGAGEMENT\s*/i, '')
        .trim();
    }
    const pdfBody = cleanedContent || `${term.documentTitle || 'Terms of Engagement'}\n\n${surveyTypeText}`.trim();

    const boldHeadingsRx = /^(Terms and Conditions\b|The surveyor who provides|Complaints Handling Procedure|STAGE 1:|STAGE 2:|DISCLAIMERS\b|Privacy and client information\b|SUBJECT:\s*SURVEY CANCELLATION NOTICE|These terms form part of the contract)/i;
    for (const para of pdfBody.split(/\n{2,}/)) {
      const trimmedPara = para.trim();
      if (!trimmedPara) continue;
      if (doc.y > 750) doc.addPage();
      const isHeading = boldHeadingsRx.test(trimmedPara);
      doc
        .font(isHeading ? 'Helvetica-Bold' : 'Helvetica')
        .fontSize(isHeading ? 9.5 : 8.8)
        .fillColor('#0f172a')
        .text(trimmedPara, 45, doc.y, {
          width: 505,
          align: 'left',
          lineGap: 1.8,
        });
      doc.moveDown(0.45);
    }

    // ================= FINAL PAGE: ELECTRONIC EXECUTION & AUDIT RECORD =================
    doc.addPage();
    if (hasLogo) {
      try {
        doc.image(logoPath, 425, 32, { width: 120 });
      } catch {
        // ignore
      }
    }
    doc.font('Helvetica-Bold').fontSize(12).fillColor('#0B1F4D').text('ELECTRONIC EXECUTION & AUDIT RECORD', 45, 50);
    doc.moveDown(0.6);
    doc.font('Helvetica').fontSize(9.5).fillColor('#1e293b');
    doc.text(`Agreement Ref: ${term.reference}`);
    doc.text(`Job Ref: ${job?.reference || term.jobId}`);
    doc.text(`Signed By: ${clientName}`);
    if (clientPhone) doc.text(`Client Phone: ${clientPhone}`);
    if (clientAddress) doc.text(`Correspondence Address: ${clientAddress}`);
    if (Array.isArray(term.confirmationsJson) && term.confirmationsJson.length > 0) {
      doc.moveDown(0.4);
      doc.font('Helvetica-Bold').text('Client Contract Pack Confirmations:');
      doc.font('Helvetica');
      for (const item of term.confirmationsJson) {
        doc.text(`• ${String(item)}`);
      }
    }
    if (term.earlyStartRequested) {
      doc.moveDown(0.3);
      doc.text('Early Start Requested (14-Day Cooling-Off Waiver): Yes');
    }
    doc.moveDown(0.4);
    doc.text(`Signed At (UTC): ${term.signedAt ? new Date(term.signedAt).toISOString() : new Date().toISOString()}`);
    doc.text(`Signer IP: ${term.signerIp || 'Recorded'}`);
    doc.text(`User Agent: ${term.signerUserAgent || 'Recorded'}`);
    doc.text(`Content/Audit Hash (SHA-256): ${term.tamperAuditHash || 'Recorded'}`);
    if (hasRicsBadge) {
      try {
        doc.image(docxRicsBadgePath, 235, 735, { width: 125 });
      } catch {
        // ignore
      }
    }

    doc.end();
  });

  const stat = fs.statSync(absPath);
  const existingCount = await prisma.document.count({
    where: { jobId: term.jobId, type: 'SIGNED_TERMS' },
  });

  const createdDoc = await prisma.document.create({
    data: {
      jobId: term.jobId,
      type: 'SIGNED_TERMS',
      storagePath: toRelativeStoragePath(absPath),
      originalName: `Signed_Terms_${job?.reference || term.reference}.pdf`,
      mime: 'application/pdf',
      size: stat.size,
      uploadedById: uploadedById || null,
      visibleToCustomer: true,
      version: existingCount + 1,
    },
  });
  await saveDocumentBlob(createdDoc.id, absPath);

  return {
    document: createdDoc,
    downloadUrl: buildDocumentDownloadUrl(createdDoc.id),
  };
};
