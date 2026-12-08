import { body, param } from 'express-validator';

export const createPaymentValidator = [
  body('courseId').optional().isMongoId().withMessage('شناسه دوره معتبر نیست'),

  body('courseIds').optional().isArray({ min: 1 }).withMessage('حداقل یک دوره باید انتخاب شود'),

  body('courseIds.*').optional().isMongoId().withMessage('شناسه دوره معتبر نیست'),

  body('cartItemIds')
    .optional()
    .isArray()
    .withMessage('شناسه‌های اقلام سبد خرید باید آرایه باشد'),

  body('cartItemIds.*').optional().isMongoId().withMessage('شناسه قلم سبد خرید معتبر نیست'),

  body('fromCart').optional().isBoolean().withMessage('مقدار fromCart باید بولین باشد'),

  body('idempotencyKey')
    .optional()
    .isString()
    .trim()
    .isLength({ min: 1, max: 128 })
    .withMessage('کلید یکتایی باید رشته‌ای بین ۱ تا ۱۲۸ کاراکتر باشد'),

  body('couponCode').optional().isString().withMessage('کد تخفیف باید متنی باشد'),

  body('paymentMethod')
    .notEmpty()
    .withMessage('روش پرداخت الزامی است')
    .isIn(['nikpal', 'zarinpal', 'wallet', 'free'])
    .withMessage('روش پرداخت معتبر نیست'),
];

export const verifyPaymentValidator = [
  // پذیرش paymentId (NikPal) یا authority (سازگاری با کلاینت قدیمی)
  body('paymentId').optional().isString().withMessage('شناسه تراکنش باید متنی باشد'),

  body('authority').optional().isString().withMessage('شناسه تراکنش باید متنی باشد'),

  body().custom((reqBody) => {
    if (!reqBody.paymentId && !reqBody.authority) {
      throw new Error('شناسه تراکنش (paymentId) الزامی است');
    }
    return true;
  }),

  // وضعیت ارسال‌شده از مرورگر غیرقابل‌اعتماد است و صرفاً جنبه اطلاعی دارد
  body('status').optional().isString().withMessage('وضعیت پرداخت باید متنی باشد'),
];

export const refundPaymentValidator = [
  body('reason')
    .notEmpty()
    .withMessage('دلیل بازپرداخت الزامی است')
    .isString()
    .isLength({ min: 3 })
    .withMessage('دلیل بازپرداخت باید حداقل 3 کاراکتر باشد'),

  body('courseIds')
    .optional()
    .isArray({ min: 1 })
    .withMessage('لیست دوره‌های بازپرداخت جزئی باید آرایه غیرخالی باشد'),

  body('courseIds.*').optional().isMongoId().withMessage('شناسه دوره معتبر نیست'),
];

export const inquiryPaymentValidator = [
  param('id').isMongoId().withMessage('شناسه تراکنش معتبر نیست'),
];

export const resolveFlaggedPaymentValidator = [
  param('id').isMongoId().withMessage('شناسه تراکنش معتبر نیست'),

  body('action')
    .notEmpty()
    .withMessage('نوع عملیات تعیین تکلیف الزامی است')
    .isIn(['approve', 'reject'])
    .withMessage('عملیات تعیین تکلیف باید approve یا reject باشد'),

  body('note')
    .notEmpty()
    .withMessage('توضیح بررسی مدیریتی الزامی است')
    .isString()
    .trim()
    .isLength({ min: 5, max: 1000 })
    .withMessage('توضیح بررسی مدیریتی باید بین ۵ تا ۱۰۰۰ کاراکتر باشد'),

  body('gatewayPaymentId')
    .optional()
    .isString()
    .trim()
    .isLength({ min: 1, max: 128 })
    .withMessage('شناسه پرداخت درگاه معتبر نیست'),
];

export const calculateFeeValidator = [
  body('amount')
    .notEmpty()
    .withMessage('مبلغ الزامی است')
    .isFloat({ gt: 0 })
    .withMessage('مبلغ باید بزرگ‌تر از صفر باشد'),
];
