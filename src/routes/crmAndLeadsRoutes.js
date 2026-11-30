import { Router } from 'express';
import {
  getCrmAndLeads,
  getCrmMetrics,
  markLeadViewed,
  getClientFile,
  createLead,
  updateLeadStatus,
  deleteLead,
  addCallLog,
  addComplaint,
  resolveComplaint,
  ingestLsdLead,
  ingestLsdEmail,
  importLsdAdmin,
} from '../controllers/crmAndLeadsController.js';
import { verifyJWT, authorizeRoles, authorizeOwner } from '../middlewares/authMiddleware.js';
import { webhookRateLimiter } from '../middlewares/rateLimiter.js';

const router = Router();

// Public / External Webhooks for Local Surveyors Direct (LSD) Ingestion
router.post('/lsd', webhookRateLimiter, ingestLsdLead);
router.post('/lsd/email', webhookRateLimiter, ingestLsdEmail);

router.use(verifyJWT);
router.use(authorizeRoles('ADMIN'));

// Menu 5: CRM & Leads Endpoints
router.get('/', getCrmAndLeads);
router.get('/metrics', getCrmMetrics);
router.get('/client-file', getClientFile);
router.post('/', createLead);
router.post('/lsd/import', importLsdAdmin);
router.delete('/:id', authorizeOwner, deleteLead);
router.patch('/:id/status', updateLeadStatus);
router.patch('/:id/view', markLeadViewed);
router.post('/call-logs', addCallLog);
router.post('/complaints', addComplaint);
router.patch('/complaints/:id/resolve', resolveComplaint);

export default router;

