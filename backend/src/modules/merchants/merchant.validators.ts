import { body, param, query } from 'express-validator';

export const listMerchantsValidator = [
  query('q').optional().isString().trim().isLength({ max: 100 }),
  query('code').optional().isString().trim(),
  query('status').optional().isIn(['pending','active','suspended','rejected','archived']),
  query('riskLevel').optional().isIn(['low','medium','high','critical']),
  query('tags').optional().isArray(),
  query('createdBy').optional().isString(),
  query('from').optional().isISO8601(),
  query('to').optional().isISO8601(),
  query('page').optional().toInt().isInt({ min: 1 }),
  query('pageSize').optional().toInt().isInt({ min: 1, max: 100 }),
  query('sortBy').optional().isString(),
  query('sortDir').optional().isIn(['asc','desc']),
];

export const createMerchantValidator = [
  body('businessName').isString().trim().notEmpty(),
  body('legalName').isString().trim().notEmpty(),
  body('nationalId').isString().trim().notEmpty(),
  body('registrationNumber').isString().trim().notEmpty(),
  body('economicCode').optional().isString().trim(),
  body('contactPerson').isString().trim().notEmpty(),
  body('mobile').isString().trim().notEmpty(),
  body('email').isEmail().normalizeEmail(),
  body('website').optional().isURL({ require_protocol: true }),
  body('description').optional().isString().trim(),
  body('riskLevel').optional().isIn(['low','medium','high','critical']),
  body('tags').optional().isArray(),
];

export const updateMerchantValidator = [
  param('id').isString().notEmpty(),
  body('businessName').optional().isString().trim().notEmpty(),
  body('legalName').optional().isString().trim().notEmpty(),
  body('nationalId').optional().isString().trim().notEmpty(),
  body('registrationNumber').optional().isString().trim().notEmpty(),
  body('economicCode').optional().isString().trim(),
  body('contactPerson').optional().isString().trim().notEmpty(),
  body('mobile').optional().isString().trim().notEmpty(),
  body('email').optional().isEmail().normalizeEmail(),
  body('website').optional().isURL({ require_protocol: true }),
  body('description').optional().isString().trim(),
  body('riskLevel').optional().isIn(['low','medium','high','critical']),
  body('tags').optional().isArray(),
];

export const statusPatchValidator = [
  param('id').isString().notEmpty(),
  body('status').isIn(['pending','active','suspended','rejected','archived']),
  body('reason').optional().isString().trim(),
];

export const notesValidators = {
  list: [param('id').isString().notEmpty()],
  create: [param('id').isString().notEmpty(), body('title').isString().trim().notEmpty(), body('content').isString().trim().notEmpty()],
  update: [param('id').isString().notEmpty(), param('noteId').isString().notEmpty(), body('title').optional().isString().trim(), body('content').optional().isString().trim()],
  remove: [param('id').isString().notEmpty(), param('noteId').isString().notEmpty()],
};