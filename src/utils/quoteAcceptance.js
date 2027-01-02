import { prisma } from '../config/db.js';
import { ApiError } from './ApiError.js';

/**
 * Clients must accept their quotation before signing terms or paying.
 * Returns the message to show when acceptance is still outstanding, otherwise null.
 * Jobs without any quotation on record (e.g. set up manually by Admin) are not blocked.
 */
export async function getQuoteAcceptanceBlock(job, db = prisma) {
  if (!job?.id) return null;

  const quotes = await db.quote.findMany({
    where: {
      deletedAt: null,
      status: { in: ['SENT', 'ACCEPTED', 'DECLINED', 'EXPIRED'] },
      OR: [{ jobId: job.id }, ...(job.leadId ? [{ jobId: null, leadId: job.leadId }] : [])],
    },
    select: { status: true },
  });

  if (quotes.length === 0 || quotes.some((q) => q.status === 'ACCEPTED')) return null;
  if (quotes.some((q) => q.status === 'SENT')) {
    return 'Please accept your quotation first. You can then sign the Terms of Engagement and make payment.';
  }
  // Only declined/expired quotes remain: block unless Admin has already moved the job on
  return ['ENQUIRY', 'QUOTE_ISSUED'].includes(job.stage)
    ? 'Your quotation is no longer valid. Please contact NJS Property Group for a new quotation.'
    : null;
}

export async function assertQuoteAccepted(job, db = prisma) {
  const message = await getQuoteAcceptanceBlock(job, db);
  if (message) throw ApiError.badRequest(message);
}
