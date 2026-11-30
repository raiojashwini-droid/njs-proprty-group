import { Router } from 'express';
import multer from 'multer';
import { getSettings, updateSettings, purgeTestData, getEmailStatus, sendTestEmail } from '../controllers/settingsController.js';
import {
  listEmailLogs,
  resendEmailLog,
  listEmailTemplates,
  testSendEmailTemplate,
} from '../controllers/emailLogController.js';
import {
  listStageTemplates,
  updateStageTemplate,
  testSendStageTemplate,
  listStageAttachments,
  uploadStageAttachment,
  replaceStageAttachment,
  deleteStageAttachment,
  downloadStageAttachment,
} from '../controllers/stageEmailController.js';
import {
  listRateCards,
  createRateCard,
  updateRateCard,
  deleteRateCard,
  createPricingRule,
  updatePricingRule,
  deletePricingRule,
} from '../controllers/rateCardController.js';
import { verifyJWT, authorizeRoles, authorizeOwner } from '../middlewares/authMiddleware.js';

const router = Router();

router.use(verifyJWT);
router.use(authorizeRoles('ADMIN'));

// Menu 11: Settings Endpoints
router.get('/', getSettings);
router.patch('/', authorizeOwner, updateSettings);
router.get('/email-status', getEmailStatus);
router.post('/test-email', sendTestEmail);
router.get('/email-logs', listEmailLogs);
router.post('/email-logs/:id/resend', resendEmailLog);
const uploadPdf = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

router.get('/email-templates', listEmailTemplates);
router.post('/email-templates/test-send', testSendEmailTemplate);
router.get('/stage-templates', listStageTemplates);
router.patch('/stage-templates/:stageKey', authorizeOwner, updateStageTemplate);
router.post('/stage-templates/:stageKey/test-send', testSendStageTemplate);
router.get('/stage-attachments', listStageAttachments);
router.post('/stage-attachments/:serviceSlug', authorizeOwner, uploadPdf.single('file'), uploadStageAttachment);
router.put('/stage-attachments/file/:id', authorizeOwner, uploadPdf.single('file'), replaceStageAttachment);
router.delete('/stage-attachments/file/:id', authorizeOwner, deleteStageAttachment);
router.get('/stage-attachments/file/:id/download', downloadStageAttachment);
router.post('/purge-test-data', authorizeOwner, purgeTestData);

// Rate Cards & Pricing Rules CRUD
router.get('/rate-cards', listRateCards);
router.post('/rate-cards', authorizeOwner, createRateCard);
router.patch('/rate-cards/:id', authorizeOwner, updateRateCard);
router.delete('/rate-cards/:id', authorizeOwner, deleteRateCard);
router.post('/pricing-rules', authorizeOwner, createPricingRule);
router.patch('/pricing-rules/:id', authorizeOwner, updatePricingRule);
router.delete('/pricing-rules/:id', authorizeOwner, deletePricingRule);

export default router;

