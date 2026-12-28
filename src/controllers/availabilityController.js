import { z } from 'zod';
import { prisma } from '../config/db.js';
import { ApiError } from '../utils/ApiError.js';
import { ApiResponse } from '../utils/ApiResponse.js';
import {
  getAvailableSlots,
  bookAppointmentAtomic,
  getEligibleSurveyors,
  getSchedulingSettings,
  postcodeMatchesCoverage,
  getSpecificDateAvailabilities,
  saveSpecificDateAvailabilities,
  getSecondarySurveyorsMap,
} from '../services/availabilityService.js';
import { formatLondonDate, formatLondonTime, londonLocalToUtc, addLondonDays } from '../utils/londonTime.js';
import { clearHistoryCache } from '../services/dashboardHistoryService.js';
import { sendInspectionBookedEmail } from '../services/emailService.js';

const bookSchema = z.object({
  jobId: z.coerce.number().int().positive(),
  surveyorId: z.coerce.number().int().positive(),
  start: z.string().min(10),
  end: z.string().min(10),
  estateAgentName: z.string().trim().max(160).optional(),
  estateAgentPhone: z.string().trim().max(64).optional(),
  estateAgentEmail: z.string().trim().max(160).optional(),
  vendorName: z.string().trim().max(160).optional(),
  vendorPhone: z.string().trim().max(64).optional(),
  accessInstructions: z.string().trim().max(2000).optional(),
});

export const getSlots = async (req, res, next) => {
  try {
    const postcode = String(req.query.postcode || '').trim().toUpperCase();
    const service = String(req.query.service || '').trim();
    const today = formatLondonDate(new Date());
    const from = String(req.query.from || today).slice(0, 10);
    const to = String(req.query.to || addLondonDays(from, 14)).slice(0, 10);

    if (!postcode) {
      throw ApiError.badRequest('postcode query parameter is required');
    }

    const rawSlots = await getAvailableSlots({ postcode, service, from, to });
    const slots =
      req.user?.role === 'CUSTOMER'
        ? rawSlots.map((s) => ({ ...s, surveyorName: 'RICS Surveyor' }))
        : rawSlots;
    return ApiResponse.success(res, { slots, total: slots.length, timezone: 'Europe/London' });
  } catch (error) {
    next(error);
  }
};

export const postBookSlot = async (req, res, next) => {
  try {
    const parsed = bookSchema.safeParse(req.body || {});
    if (!parsed.success) {
      throw ApiError.badRequest(parsed.error.issues[0]?.message || 'Invalid booking request');
    }
    const d = parsed.data;

    const job = await prisma.job.findUnique({
      where: { id: d.jobId },
      include: { invoices: true, terms: true },
    });
    if (!job) throw ApiError.notFound(`Job #${d.jobId} not found`);

    // Ownership & payment verification for CUSTOMER role
    if (req.user.role === 'CUSTOMER') {
      const userEmail = (req.user.email || '').toLowerCase().trim();
      const ownsJob =
        job.clientId === req.user.id ||
        (job.clientEmail && job.clientEmail.toLowerCase().trim() === userEmail);
      if (!ownsJob) {
        throw ApiError.notFound(`Job #${d.jobId} not found`);
      }
      const hasPaidInvoice = job.invoices.some((inv) => inv.status === 'PAID');
      if (!hasPaidInvoice) {
        throw ApiError.badRequest('Payment must be verified before booking a survey appointment.');
      }
    }

    const result = await bookAppointmentAtomic({
      jobId: job.id,
      surveyorId: d.surveyorId,
      start: d.start,
      end: d.end,
      createdById: req.user.id,
      requireVerified: req.user.role !== 'ADMIN',
      accessDetails: {
        estateAgentName: d.estateAgentName,
        estateAgentPhone: d.estateAgentPhone,
        estateAgentEmail: d.estateAgentEmail,
        vendorName: d.vendorName,
        vendorPhone: d.vendorPhone,
        accessInstructions: d.accessInstructions,
      },
    });

    return ApiResponse.created(
      res,
      {
        appointment: result.appointment,
        jobReference: result.job.reference,
        stage: result.job.stage,
        surveyorName: req.user?.role === 'CUSTOMER' ? 'RICS Surveyor' : result.surveyor.name,
      },
      'Appointment booked successfully'
    );
  } catch (error) {
    next(error);
  }
};

export const getAdminDiary = async (req, res, next) => {
  try {
    const today = formatLondonDate(new Date());
    const from = String(req.query.from || today).slice(0, 10);
    const to = String(req.query.to || addLondonDays(from, 6)).slice(0, 10);
    const startUtc = londonLocalToUtc(from, '00:00');
    const endUtc = londonLocalToUtc(addLondonDays(to, 1), '00:00');

    const filterSurveyorId = req.query.surveyorId ? parseInt(req.query.surveyorId, 10) : null;
    const filterService = req.query.service ? String(req.query.service).trim() : '';
    const filterStatus = req.query.status ? String(req.query.status).trim().toUpperCase() : '';

    const isReportDueFilter = filterStatus === 'REPORT_DUE';
    const apptWhere = {
      start: { lt: endUtc },
      end: { gt: startUtc },
      ...(filterSurveyorId ? { surveyorId: filterSurveyorId } : {}),
      ...(filterStatus && !isReportDueFilter ? { status: filterStatus } : { status: { not: 'CANCELLED' } }),
      ...(filterService ? { job: { serviceType: filterService } } : {}),
    };

    const [surveyors, appointments, scheduledJobsWithoutAppt, timeOffs, availabilities, specificAvails, unscheduledJobs, reportDueJobs, approvalSetting, colourSetting, secondaryMap] = await Promise.all([
      prisma.user.findMany({
        where: { role: 'SURVEYOR', status: 'ACTIVE' },
        select: { id: true, name: true, email: true, surveyorProfile: true },
        orderBy: { name: 'asc' },
      }),
      isReportDueFilter
        ? Promise.resolve([])
        : prisma.appointment.findMany({
        where: apptWhere,
        include: {
          job: {
            select: {
              id: true,
              reference: true,
              propertyAddress: true,
              postcode: true,
              serviceType: true,
              clientName: true,
              stage: true,
            },
          },
          surveyor: { select: { id: true, name: true } },
        },
        orderBy: { start: 'asc' },
        take: 600,
      }),
      isReportDueFilter
        ? Promise.resolve([])
        : prisma.job.findMany({
        where: {
          cancelled: false,
          inspectionDate: { gte: startUtc, lt: endUtc },
          appointments: { none: { status: 'SCHEDULED' } },
          ...(filterSurveyorId ? { surveyorId: filterSurveyorId } : {}),
          ...(filterService ? { serviceType: filterService } : {}),
        },
        select: {
          id: true,
          reference: true,
          propertyAddress: true,
          postcode: true,
          serviceType: true,
          clientName: true,
          stage: true,
          surveyorId: true,
          inspectionDate: true,
          inspectionTime: true,
          surveyor: { select: { id: true, name: true } },
        },
        orderBy: { inspectionDate: 'asc' },
        take: 300,
      }),
      prisma.timeOff.findMany({
        where: {
          from: { lt: endUtc },
          to: { gt: startUtc },
          ...(filterSurveyorId ? { surveyorId: filterSurveyorId } : {}),
        },
        include: { surveyor: { select: { id: true, name: true } } },
        orderBy: { from: 'asc' },
      }),
      prisma.availability.findMany({
        where: {
          active: true,
          ...(filterSurveyorId ? { surveyorId: filterSurveyorId } : {}),
        },
        orderBy: [{ weekday: 'asc' }, { startTime: 'asc' }],
      }),
      getSpecificDateAvailabilities(),
      prisma.job.findMany({
        where: {
          cancelled: false,
          stage: { in: ['TERMS_SIGNED', 'PAID'] },
          inspectionDate: null,
          appointments: { none: { status: 'SCHEDULED' } },
          ...(filterSurveyorId ? { surveyorId: filterSurveyorId } : {}),
          ...(filterService ? { serviceType: filterService } : {}),
        },
        select: {
          id: true,
          reference: true,
          propertyAddress: true,
          postcode: true,
          serviceType: true,
          stage: true,
          clientName: true,
          surveyorId: true,
          updatedAt: true,
        },
        orderBy: { updatedAt: 'desc' },
        take: 200,
      }),
      (filterStatus && !isReportDueFilter)
        ? Promise.resolve([])
        : prisma.job.findMany({
        where: {
          cancelled: false,
          stage: { not: 'COMPLETE' },
          reportDueDate: { gte: startUtc, lt: endUtc },
          ...(filterSurveyorId ? { surveyorId: filterSurveyorId } : {}),
          ...(filterService ? { serviceType: filterService } : {}),
        },
        select: {
          id: true,
          reference: true,
          propertyAddress: true,
          postcode: true,
          serviceType: true,
          clientName: true,
          stage: true,
          surveyorId: true,
          reportDueDate: true,
          surveyor: { select: { id: true, name: true } },
        },
        orderBy: { reportDueDate: 'asc' },
        take: 300,
      }),
      prisma.systemSetting.findUnique({ where: { key: 'time_off_requires_approval' } }).catch(() => null),
      prisma.systemSetting.findUnique({ where: { key: 'calendar_colour_preferences' } }).catch(() => null),
      getSecondarySurveyorsMap(),
    ]);

    const virtualAppointments = scheduledJobsWithoutAppt.map((j) => {
      const startDt = new Date(j.inspectionDate);
      const timeMatch = String(j.inspectionTime || '').match(/(\d{1,2}):(\d{2})/);
      if (timeMatch) {
        startDt.setUTCHours(parseInt(timeMatch[1], 10), parseInt(timeMatch[2], 10), 0, 0);
      } else if (startDt.getUTCHours() === 0 && startDt.getUTCMinutes() === 0) {
        startDt.setUTCHours(10, 0, 0, 0);
      }
      const endDt = new Date(startDt.getTime() + 120 * 60 * 1000);
      let resolvedSurveyor = j.surveyor || null;
      if (!resolvedSurveyor && j.postcode) {
        const matched = surveyors.find((s) => postcodeMatchesCoverage(s.surveyorProfile?.postcodesCovered, j.postcode));
        if (matched) resolvedSurveyor = { id: matched.id, name: matched.name };
      }
      return {
        id: `job-${j.id}`,
        jobId: j.id,
        surveyorId: resolvedSurveyor?.id || j.surveyorId || null,
        start: startDt.toISOString(),
        end: endDt.toISOString(),
        status: j.stage === 'COMPLETE' ? 'COMPLETED' : 'SCHEDULED',
        isVirtualFromJob: true,
        job: {
          id: j.id,
          reference: j.reference,
          propertyAddress: j.propertyAddress,
          postcode: j.postcode,
          serviceType: j.serviceType,
          clientName: j.clientName,
          stage: j.stage,
        },
        surveyor: resolvedSurveyor,
      };
    });

    const surveyorById = new Map(surveyors.map((s) => [s.id, s]));
    const allAppointments = [...appointments, ...virtualAppointments]
      .filter((appt) => !filterStatus || isReportDueFilter || appt.status === filterStatus)
      .map((appt) => {
        const secId = secondaryMap[String(appt.jobId)] || null;
        const secSurv = secId ? surveyorById.get(Number(secId)) : null;
        return {
          ...appt,
          secondarySurveyorId: secId ? Number(secId) : null,
          secondarySurveyor: secSurv ? { id: secSurv.id, name: secSurv.name } : null,
        };
      })
      .sort((a, b) => new Date(a.start) - new Date(b.start));

    // Detect any overlapping appointments or time-off conflicts in the visible range
    const conflictSet = new Set();
    for (let i = 0; i < allAppointments.length; i += 1) {
      const a = allAppointments[i];
      if (a.status !== 'SCHEDULED') continue;
      for (const t of timeOffs) {
        if (t.surveyorId === a.surveyorId && new Date(t.from) < new Date(a.end) && new Date(t.to) > new Date(a.start)) {
          conflictSet.add(a.id);
        }
      }
      for (let j = i + 1; j < allAppointments.length; j += 1) {
        const b = allAppointments[j];
        if (b.status !== 'SCHEDULED' || !a.surveyorId || b.surveyorId !== a.surveyorId) continue;
        if (new Date(a.start) < new Date(b.end) && new Date(a.end) > new Date(b.start)) {
          conflictSet.add(a.id);
          conflictSet.add(b.id);
        }
      }
    }

    const services = Array.from(
      new Set([
        ...allAppointments.map((a) => a.job?.serviceType).filter(Boolean),
        ...unscheduledJobs.map((j) => j.serviceType).filter(Boolean),
      ])
    ).sort();

    const filteredSpecificAvails = specificAvails.filter(
      (a) => a && a.active !== false && (!filterSurveyorId || Number(a.surveyorId) === filterSurveyorId)
    );

    let colourPreferences = { surveyors: {}, reportDue: 'amber', adminTask: 'blue' };
    try {
      if (colourSetting?.value) {
        const parsed = JSON.parse(colourSetting.value);
        if (parsed && typeof parsed === 'object') {
          colourPreferences = {
            surveyors: parsed.surveyors && typeof parsed.surveyors === 'object' ? parsed.surveyors : {},
            reportDue: parsed.reportDue || 'amber',
            adminTask: parsed.adminTask || 'blue',
          };
        }
      }
    } catch {
      // default palette
    }

    return ApiResponse.success(res, {
      from,
      to,
      timezone: 'Europe/London',
      surveyors,
      appointments: allAppointments,
      timeOffs,
      availabilities: [...availabilities, ...filteredSpecificAvails],
      unscheduledJobs,
      reportDueJobs,
      conflictIds: Array.from(conflictSet),
      services,
      timeOffRequiresApproval: String(approvalSetting?.value || '').toLowerCase() === 'true',
      colourPreferences,
    });
  } catch (error) {
    next(error);
  }
};

export const saveCalendarColours = async (req, res, next) => {
  try {
    const body = req.body || {};
    const nextPrefs = {
      surveyors: body.surveyors && typeof body.surveyors === 'object' ? body.surveyors : {},
      reportDue: String(body.reportDue || 'amber'),
      adminTask: String(body.adminTask || 'blue'),
    };
    await prisma.systemSetting.upsert({
      where: { key: 'calendar_colour_preferences' },
      update: { value: JSON.stringify(nextPrefs) },
      create: { key: 'calendar_colour_preferences', value: JSON.stringify(nextPrefs) },
    });
    return ApiResponse.success(res, { colourPreferences: nextPrefs }, 'Calendar colours updated.');
  } catch (error) {
    next(error);
  }
};

export const rescheduleAppointment = async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { start, end, surveyorId } = req.body || {};
    const existing = await prisma.appointment.findUnique({ where: { id } });
    if (!existing) throw ApiError.notFound('Appointment not found');

    const targetSurveyorId = surveyorId ? parseInt(surveyorId, 10) : existing.surveyorId;
    const startDt = new Date(start);
    const endDt = new Date(end);
    if (Number.isNaN(startDt.getTime()) || Number.isNaN(endDt.getTime()) || endDt <= startDt) {
      throw ApiError.badRequest('Valid start and end timestamps are required');
    }

    const { travelBufferMinutes } = await getSchedulingSettings();
    const bufferMs = travelBufferMinutes * 60 * 1000;
    const bufferedStart = new Date(startDt.getTime() - bufferMs);
    const bufferedEnd = new Date(endDt.getTime() + bufferMs);

    const updated = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM surveyor_profiles WHERE userId = ${targetSurveyorId} FOR UPDATE`;

      const timeOffConflict = await tx.timeOff.findFirst({
        where: { surveyorId: targetSurveyorId, from: { lt: endDt }, to: { gt: startDt } },
      });
      if (timeOffConflict) {
        throw ApiError.conflict('Surveyor is on time off during the requested slot.');
      }

      const overlap = await tx.appointment.findFirst({
        where: {
          id: { not: id },
          surveyorId: targetSurveyorId,
          status: 'SCHEDULED',
          start: { lt: bufferedEnd },
          end: { gt: bufferedStart },
        },
      });
      if (overlap) {
        throw ApiError.conflict('Requested reschedule slot overlaps another appointment.');
      }

      const appt = await tx.appointment.update({
        where: { id },
        data: { surveyorId: targetSurveyorId, start: startDt, end: endDt },
      });

      const timeRange = `${formatLondonTime(startDt)} - ${formatLondonTime(endDt)}`;
      await tx.job.update({
        where: { id: existing.jobId },
        data: { surveyorId: targetSurveyorId, inspectionDate: startDt, inspectionTime: timeRange },
      });

      await tx.auditLog.create({
        data: {
          jobId: existing.jobId,
          userId: req.user.id,
          action: 'APPOINTMENT_RESCHEDULED',
          details: `Appointment #${id} rescheduled to ${formatLondonDate(startDt)} ${timeRange} (Europe/London).`,
        },
      });

      return appt;
    });

    clearHistoryCache();

    // Send reschedule confirmation email & in-app notification only if slot or surveyor changed (non-blocking)
    const apptChanged =
      new Date(existing.start).getTime() !== startDt.getTime() ||
      new Date(existing.end).getTime() !== endDt.getTime() ||
      Number(existing.surveyorId || 0) !== Number(targetSurveyorId || 0);

    if (apptChanged) {
      try {
        const [jobInfo, srvInfo] = await Promise.all([
          prisma.job.findUnique({ where: { id: existing.jobId } }),
          prisma.user.findUnique({ where: { id: targetSurveyorId }, select: { id: true, name: true } }),
        ]);
        const timeRange = `${formatLondonTime(startDt)} - ${formatLondonTime(endDt)}`;
        if (jobInfo?.clientEmail && jobInfo.clientEmail.includes('@')) {
          await sendInspectionBookedEmail({
            to: jobInfo.clientEmail,
            clientName: jobInfo.clientName || 'Valued Client',
            jobRef: jobInfo.reference,
            jobId: jobInfo.id,
            propertyAddress: jobInfo.propertyAddress || 'Subject Property',
            surveyType: jobInfo.serviceType || 'RICS Property Survey',
            inspectionDate: formatLondonDate(startDt),
            inspectionTime: timeRange,
            surveyorName: srvInfo?.name || 'RICS Surveyor',
          }).catch(() => {});
        }
        if (jobInfo?.clientId) {
          await prisma.notification
            .create({
              data: {
                userId: jobInfo.clientId,
                role: 'CUSTOMER',
                title: 'Inspection Appointment Rescheduled',
                desc: `Your inspection for ${jobInfo.propertyAddress} is now scheduled for ${formatLondonDate(startDt)} (${timeRange}).`,
                type: 'INSPECTION',
                link: '/customer/appointment-details',
              },
            })
            .catch(() => {});
        }
      } catch {
        // non-blocking
      }
    }

    return ApiResponse.success(res, { appointment: updated }, 'Appointment rescheduled');
  } catch (error) {
    next(error);
  }
};

export const getMyScheduleConfig = async (req, res, next) => {
  try {
    const surveyorId = req.user.role === 'ADMIN' && req.query.surveyorId
      ? parseInt(req.query.surveyorId, 10)
      : req.user.id;

    const [availabilities, specificAvails, timeOffs] = await Promise.all([
      prisma.availability.findMany({ where: { surveyorId }, orderBy: [{ weekday: 'asc' }, { startTime: 'asc' }] }),
      getSpecificDateAvailabilities(),
      prisma.timeOff.findMany({ where: { surveyorId }, orderBy: { from: 'asc' } }),
    ]);

    const surveyorSpecific = specificAvails.filter((a) => Number(a.surveyorId) === Number(surveyorId));
    return ApiResponse.success(res, { availabilities: [...availabilities, ...surveyorSpecific], timeOffs });
  } catch (error) {
    next(error);
  }
};

export const addAvailabilityWindow = async (req, res, next) => {
  try {
    const surveyorId = req.user.role === 'ADMIN' && req.body.surveyorId
      ? parseInt(req.body.surveyorId, 10)
      : req.user.id;
    const { weekday, specificDate, startTime, endTime } = req.body || {};

    if (specificDate) {
      const cleanDate = String(specificDate).slice(0, 10);
      const list = await getSpecificDateAvailabilities();
      const availability = {
        id: `sd-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        surveyorId,
        specificDate: cleanDate,
        weekday: null,
        startTime: String(startTime),
        endTime: String(endTime),
        active: true,
      };
      list.push(availability);
      await saveSpecificDateAvailabilities(list);
      return ApiResponse.created(res, { availability }, 'Specific date availability added');
    }

    const availability = await prisma.availability.create({
      data: {
        surveyorId,
        weekday: parseInt(weekday, 10),
        startTime: String(startTime),
        endTime: String(endTime),
        active: true,
      },
    });
    return ApiResponse.created(res, { availability }, 'Availability window added');
  } catch (error) {
    next(error);
  }
};

export const deleteAvailabilityWindow = async (req, res, next) => {
  try {
    const rawId = String(req.params.id || '');
    if (rawId.startsWith('sd-')) {
      const list = await getSpecificDateAvailabilities();
      const existing = list.find((item) => item.id === rawId);
      if (!existing) throw ApiError.notFound('Availability window not found');
      if (req.user.role !== 'ADMIN' && Number(existing.surveyorId) !== req.user.id) {
        throw ApiError.forbidden('Not authorized');
      }
      await saveSpecificDateAvailabilities(list.filter((item) => item.id !== rawId));
      return ApiResponse.success(res, { id: rawId }, 'Availability window deleted');
    }

    const id = parseInt(rawId, 10);
    const existing = await prisma.availability.findUnique({ where: { id } });
    if (!existing) throw ApiError.notFound('Availability window not found');
    if (req.user.role !== 'ADMIN' && existing.surveyorId !== req.user.id) {
      throw ApiError.forbidden('Not authorized');
    }
    await prisma.availability.delete({ where: { id } });
    return ApiResponse.success(res, { id }, 'Availability window deleted');
  } catch (error) {
    next(error);
  }
};

export const updateAvailabilityWindow = async (req, res, next) => {
  try {
    const rawId = String(req.params.id || '');
    const { weekday, specificDate, startTime, endTime } = req.body || {};

    if (rawId.startsWith('sd-')) {
      const list = await getSpecificDateAvailabilities();
      const idx = list.findIndex((item) => item.id === rawId);
      if (idx === -1) throw ApiError.notFound('Availability window not found');
      if (req.user.role !== 'ADMIN' && Number(list[idx].surveyorId) !== req.user.id) {
        throw ApiError.forbidden('Not authorized');
      }
      list[idx] = {
        ...list[idx],
        ...(specificDate !== undefined ? { specificDate: String(specificDate).slice(0, 10) } : {}),
        ...(startTime !== undefined ? { startTime: String(startTime) } : {}),
        ...(endTime !== undefined ? { endTime: String(endTime) } : {}),
      };
      await saveSpecificDateAvailabilities(list);
      return ApiResponse.success(res, { availability: list[idx] }, 'Availability window updated');
    }

    const id = parseInt(rawId, 10);
    const existing = await prisma.availability.findUnique({ where: { id } });
    if (!existing) throw ApiError.notFound('Availability window not found');
    if (req.user.role !== 'ADMIN' && existing.surveyorId !== req.user.id) {
      throw ApiError.forbidden('Not authorized');
    }
    const data = {};
    if (weekday !== undefined) data.weekday = parseInt(weekday, 10);
    if (startTime !== undefined) data.startTime = String(startTime);
    if (endTime !== undefined) data.endTime = String(endTime);
    const availability = await prisma.availability.update({ where: { id }, data });
    return ApiResponse.success(res, { availability }, 'Availability window updated');
  } catch (error) {
    next(error);
  }
};

export const addTimeOff = async (req, res, next) => {
  try {
    const surveyorId = req.user.role === 'ADMIN' && req.body.surveyorId
      ? parseInt(req.body.surveyorId, 10)
      : req.user.id;
    const { from, to, reason } = req.body || {};
    let resolvedReason = reason || null;
    if (req.user.role === 'SURVEYOR') {
      const approvalSetting = await prisma.systemSetting
        .findUnique({ where: { key: 'time_off_requires_approval' } })
        .catch(() => null);
      if (String(approvalSetting?.value || '').toLowerCase() === 'true') {
        resolvedReason = `[PENDING APPROVAL] ${resolvedReason || 'Requested day off'}`;
      }
    }
    const timeOff = await prisma.timeOff.create({
      data: {
        surveyorId,
        from: new Date(from),
        to: new Date(to),
        reason: resolvedReason,
      },
    });
    clearHistoryCache();
    return ApiResponse.created(res, { timeOff }, 'Time off recorded');
  } catch (error) {
    next(error);
  }
};

export const deleteTimeOff = async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const existing = await prisma.timeOff.findUnique({ where: { id } });
    if (!existing) throw ApiError.notFound('Time off record not found');
    if (req.user.role !== 'ADMIN' && existing.surveyorId !== req.user.id) {
      throw ApiError.forbidden('Not authorized');
    }
    await prisma.timeOff.delete({ where: { id } });
    return ApiResponse.success(res, { id }, 'Time off deleted');
  } catch (error) {
    next(error);
  }
};

export const updateTimeOff = async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const existing = await prisma.timeOff.findUnique({ where: { id } });
    if (!existing) throw ApiError.notFound('Time off record not found');
    if (req.user.role !== 'ADMIN' && existing.surveyorId !== req.user.id) {
      throw ApiError.forbidden('Not authorized');
    }
    const { from, to, reason } = req.body || {};
    const data = {};
    if (from !== undefined) data.from = new Date(from);
    if (to !== undefined) data.to = new Date(to);
    if (reason !== undefined) data.reason = reason || null;
    const timeOff = await prisma.timeOff.update({ where: { id }, data });
    clearHistoryCache();
    return ApiResponse.success(res, { timeOff }, 'Time off updated');
  } catch (error) {
    next(error);
  }
};
