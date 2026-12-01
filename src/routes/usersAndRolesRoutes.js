import { Router } from 'express';
import {
  getUsersAndRoles,
  getUsersMetrics,
  createUser,
  updateUser,
  deleteUser,
  getRolePermissions,
  updateRolePermissions,
} from '../controllers/usersAndRolesController.js';
import { exportCustomerData, anonymiseCustomerData } from '../controllers/gdprController.js';
import {
  inviteAdminUser,
  setAdminStatus,
  getAdminActivityLogs,
} from '../controllers/adminSecurityController.js';
import { verifyJWT, authorizeRoles, authorizeOwner } from '../middlewares/authMiddleware.js';

const router = Router();

router.use(verifyJWT);

// Authenticated users (Admin, Surveyor, Customer) can read their role menu permissions
router.get('/permissions', getRolePermissions);

// Only Superadmin / Admin can manage users and update RBAC permissions
router.use(authorizeRoles('ADMIN'));

router.put('/permissions', authorizeOwner, updateRolePermissions);

// P42: Owner-only Admin Team Management & Activity Log
router.post('/admin-team/invite', authorizeOwner, inviteAdminUser);
router.post('/admin-team/:id/disable', authorizeOwner, setAdminStatus(false));
router.post('/admin-team/:id/reactivate', authorizeOwner, setAdminStatus(true));
router.get('/activity-logs', authorizeOwner, getAdminActivityLogs);

// Menu 2: Users & Roles Endpoints
router.get('/', getUsersAndRoles);
router.get('/metrics', getUsersMetrics);
router.post('/', authorizeOwner, createUser);
router.patch('/:id', authorizeOwner, updateUser);
router.delete('/:id', authorizeOwner, deleteUser);
router.get('/:id/gdpr-export', authorizeOwner, exportCustomerData);
router.post('/:id/gdpr-anonymise', authorizeOwner, anonymiseCustomerData);

export default router;

