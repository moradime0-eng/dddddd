import { Router } from 'express';
import { callbackPayment } from '../controllers/paymentController';

/** Singular path retained for the documented NikPal callback contract. */
const router = Router();
router.get('/callback', callbackPayment);
router.post('/callback', callbackPayment);

export default router;
