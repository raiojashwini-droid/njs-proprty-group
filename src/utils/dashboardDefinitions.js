/**
 * P35 Canonical SurveyBooker-style Dashboard Counter Definitions.
 * Shared between GET /api/v1/dashboard/summary and filtered list endpoints
 * so counter numbers always equal the exact filtered list row counts.
 */

const PRE_BOOKING_STAGES = ['QUOTE_ACCEPTED', 'TERMS_SIGNED', 'PAID'];

// Same paid + signed rule the booking endpoints enforce before a survey can be booked.
const PAID_AND_SIGNED = {
  invoices: { some: { status: 'PAID' } },
  terms: { some: { signed: true } },
};

export const DASHBOARD_COUNTER_WHERE = {
  'not-viewed': {
    entity: 'lead',
    where: { isHistorical: false, viewedAt: null, status: { not: 'LOST' } },
  },
  'quotes-to-submit': {
    entity: 'lead',
    where: { isHistorical: false, status: { in: ['NEW', 'CONTACTED'] }, quotes: { none: { deletedAt: null } } },
  },
  'terms-to-send': {
    entity: 'job',
    where: {
      isHistorical: false,
      cancelled: false,
      stage: { in: ['QUOTE_ACCEPTED', 'PAID'] },
      terms: { none: { signed: true } },
    },
  },
  'appointments-to-book': {
    entity: 'job',
    where: {
      isHistorical: false,
      cancelled: false,
      stage: { in: ['PAID', 'TERMS_SIGNED'] },
      inspectionDate: null,
      appointments: { none: { status: { in: ['TO_CONFIRM', 'CONFIRMED', 'SCHEDULED'] } } },
    },
  },
  // Paid + signed, no survey date yet. Mutually exclusive with 'booked-surveys'.
  'pending-booking': {
    entity: 'job',
    where: {
      isHistorical: false,
      cancelled: false,
      ...PAID_AND_SIGNED,
      stage: { in: PRE_BOOKING_STAGES },
      inspectionDate: null,
      appointments: { none: { status: { in: ['TO_CONFIRM', 'CONFIRMED', 'SCHEDULED'] } } },
    },
  },
  // Paid + signed + booked, until the inspection is done.
  'booked-surveys': {
    entity: 'job',
    where: {
      isHistorical: false,
      cancelled: false,
      ...PAID_AND_SIGNED,
      OR: [
        { stage: 'BOOKED' },
        // A date set from the Job File does not move the stage to BOOKED.
        { stage: { in: PRE_BOOKING_STAGES }, inspectionDate: { not: null } },
        {
          stage: { in: PRE_BOOKING_STAGES },
          appointments: { some: { status: { in: ['CONFIRMED', 'SCHEDULED'] } } },
        },
      ],
    },
  },
  'appointments-to-confirm': {
    entity: 'job',
    where: {
      isHistorical: false,
      cancelled: false,
      appointments: { some: { status: { in: ['TO_CONFIRM', 'PROPOSED'] } } },
    },
  },
  'reports-to-submit': {
    entity: 'job',
    where: {
      cancelled: false,
      stage: { not: 'COMPLETE' },
      OR: [
        { isHistorical: false, stage: { in: ['INSPECTED', 'DRAFTING', 'QA_REVIEW'] } },
        { isHistorical: false, reportVersions: { some: { status: 'QA_REJECTED' } } },
        { reportDueDate: { not: null } },
      ],
    },
  },
};
