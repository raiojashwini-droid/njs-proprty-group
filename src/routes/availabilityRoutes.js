import { Router } from 'express';
import {
  getSlots,
  postBookSlot,
  getAdminDiary,
  rescheduleAppointment,
  getMyScheduleConfig,
  addAvailabilityWindow,
  updateAvailabilityWindow,
  deleteAvailabilityWindow,
  addTimeOff,
  updateTimeOff,
  deleteTimeOff,
  saveCalendarColours,
} from '../controllers/availabilityController.js';
import { verifyJWT, authorizeRoles } from '../middlewares/authMiddleware.js';

const router = Router();

router.use(verifyJWT);

router.get('/slots', authorizeRoles('ADMIN', 'CUSTOMER', 'SURVEYOR'), getSlots);
router.post('/book', authorizeRoles('ADMIN'), postBookSlot);
router.get('/diary', authorizeRoles('ADMIN'), getAdminDiary);
router.put('/colours', authorizeRoles('ADMIN'), saveCalendarColours);
router.patch('/appointments/:id/reschedule', authorizeRoles('ADMIN'), rescheduleAppointment);

router.get('/schedule-config', authorizeRoles('ADMIN', 'SURVEYOR'), getMyScheduleConfig);
router.post('/windows', authorizeRoles('ADMIN', 'SURVEYOR'), addAvailabilityWindow);
router.patch('/windows/:id', authorizeRoles('ADMIN', 'SURVEYOR'), updateAvailabilityWindow);
router.delete('/windows/:id', authorizeRoles('ADMIN', 'SURVEYOR'), deleteAvailabilityWindow);
router.post('/time-off', authorizeRoles('ADMIN', 'SURVEYOR'), addTimeOff);
router.patch('/time-off/:id', authorizeRoles('ADMIN', 'SURVEYOR'), updateTimeOff);
router.delete('/time-off/:id', authorizeRoles('ADMIN', 'SURVEYOR'), deleteTimeOff);

export default router;
