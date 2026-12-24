import { Router } from 'express';
import { verifyJWT, authorizeRoles } from '../middlewares/authMiddleware.js';
import { uploadAnyProtectedDocument } from '../middlewares/uploadMiddleware.js';
import { downloadDocument, uploadProtectedDocument, deleteProtectedDocument } from '../controllers/documentController.js';

const router = Router();

router.use(verifyJWT);

router.get('/:id/download', downloadDocument);
router.post('/upload', uploadAnyProtectedDocument.single('file'), uploadProtectedDocument);
router.delete('/:id', authorizeRoles('ADMIN'), deleteProtectedDocument);

export default router;
