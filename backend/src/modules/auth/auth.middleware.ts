import { NextFunction, Response } from 'express';
import { sendError } from '../../shared/api-response';
import { UserModel } from '../users/user.model';
import { tokenService } from './token.service';
import { AuthenticatedRequest } from './auth.types';
import { securityLog } from '../../platform/logging/logger';

export async function authGuard(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7) : undefined;

  if (!token) {
    securityLog.warn('Missing Authorization header');
    sendError(res, 401, 'احراز هویت لازم است.');
    return;
  }

  try {
    const payload = tokenService.verifyAccessToken(token);
    const user = await UserModel.findById(payload.sub).populate({ path: 'role', populate: { path: 'permissions' } });
    if (!user || user.status !== 'active') {
      securityLog.warn('Invalid session or inactive user');
      sendError(res, 401, 'نشست معتبر نیست.');
      return;
    }

    const populatedRole = user.role as unknown as { _id: unknown; key?: string; permissions?: Array<{ key?: string }> };
    req.user = {
      id: user.id,
      role: populatedRole.key || user.role.toString(),
      permissions: populatedRole.permissions?.map((permission) => permission.key).filter((key): key is string => Boolean(key)) ?? [],
    };
    next();
  } catch {
    securityLog.warn('Invalid access token');
    sendError(res, 401, 'نشست معتبر نیست.');
  }
}

export function roleGuard(_roles: string[]) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      sendError(res, 401, 'احراز هویت لازم است.');
      return;
    }
    if (_roles.length === 0 || _roles.includes(req.user.role)) {
      next();
      return;
    }
    sendError(res, 403, 'دسترسی غیرمجاز.');
  };
}

export function permissionGuard(_permissions: string[]) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      sendError(res, 401, 'احراز هویت لازم است.');
      return;
    }
    if (req.user.role === 'super_admin' || req.user.permissions.includes('*')) {
      next();
      return;
    }
    const hasPermission = _permissions.length === 0 || _permissions.some((p) => req.user!.permissions.includes(p));
    if (hasPermission) {
      next();
      return;
    }
    sendError(res, 403, 'دسترسی غیرمجاز.');
  };
}

export function sessionGuard(_req: AuthenticatedRequest, _res: Response, next: NextFunction): void {
  next();
}
