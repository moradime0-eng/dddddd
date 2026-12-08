import { Router } from 'express';
import {
  createPayment,
  callbackPayment,
  verifyPaymentEndpoint,
  paymentHistory,
  getPaymentDetails,
  getPaymentPollingStatus,
  adminAllPayments,
  adminPaymentStats,
  adminRefund,
  adminInspectFlaggedPayment,
  adminResolveFlaggedPayment,
  calculateFee,
  inquiryPayment,
  reversePaymentEndpoint,
} from '../controllers/paymentController';
import { authenticate } from '../middlewares/auth';
import { authorize } from '../middlewares/authorize';
import { validate } from '../middlewares/validate';
import {
  createPaymentValidator,
  verifyPaymentValidator,
  refundPaymentValidator,
  inquiryPaymentValidator,
  resolveFlaggedPaymentValidator,
  calculateFeeValidator,
} from '../validators/paymentValidator';
import { UserRole } from '../types';

const router = Router();

// ==================== Callback (بدون احراز هویت — پارامترها کاملاً غیرقابل‌اعتماد) ====================
router.get('/callback', callbackPayment);
router.post('/callback', callbackPayment);

// ==================== احراز هویت برای سایر endpointها ====================
router.use(authenticate);

// ==================== ادمین ====================
router.get('/admin/all', authorize(UserRole.ADMIN), adminAllPayments);
router.get('/admin/stats', authorize(UserRole.ADMIN), adminPaymentStats);
router.get(
  '/admin/:id/flagged-inspect',
  authorize(UserRole.ADMIN),
  validate(inquiryPaymentValidator),
  adminInspectFlaggedPayment,
);
router.post(
  '/admin/:id/resolve-flagged',
  authorize(UserRole.ADMIN),
  validate(resolveFlaggedPaymentValidator),
  adminResolveFlaggedPayment,
);
router.post(
  '/admin/:id/refund',
  authorize(UserRole.ADMIN),
  validate(refundPaymentValidator),
  adminRefund,
);
router.post('/admin/:id/reverse', authorize(UserRole.ADMIN), reversePaymentEndpoint);

// ==================== پرداخت کاربر ====================
router.post('/', validate(createPaymentValidator), createPayment);
router.post('/verify', validate(verifyPaymentValidator), verifyPaymentEndpoint);
router.get('/history', paymentHistory);
router.post('/calculate-fee', validate(calculateFeeValidator), calculateFee);

// ==================== جزئیات، وضعیت Polling و استعلام ====================
router.get('/:id/status', validate(inquiryPaymentValidator), getPaymentPollingStatus);
router.get('/:id', validate(inquiryPaymentValidator), getPaymentDetails);
router.post('/:id/inquiry', validate(inquiryPaymentValidator), inquiryPayment);

export default router;
