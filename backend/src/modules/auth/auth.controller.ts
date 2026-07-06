import { Request, Response } from 'express';
import { getConfig } from '../../platform/config/config';
import { sendSuccess } from '../../shared/api-response';
import { authService, AuthError } from './auth.service';
import { AuthenticatedRequest, UserAgentInfo } from './auth.types';

function requestContext(req: Request): UserAgentInfo {
  return {
    ip: req.ip,
    userAgent: req.headers['user-agent'],
  };
}

function setRefreshCookie(res: Response, refreshToken: string): void {
  const cfg = getConfig();
  res.cookie(cfg.jwt.refreshCookieName, refreshToken, {
    httpOnly: true,
    secure: cfg.jwt.secureCookies,
    sameSite: 'strict',
    path: '/api/auth',
  });
}

function clearRefreshCookie(res: Response): void {
  const cfg = getConfig();
  res.clearCookie(cfg.jwt.refreshCookieName, { path: '/api/auth' });
}

export class AuthController {
  async login(req: Request, res: Response): Promise<Response> {
    const result = await authService.login({
      identifier: req.body.identifier,
      password: req.body.password,
      totpCode: req.body.totpCode,
      context: requestContext(req),
    });
    setRefreshCookie(res, result.tokens.refreshToken);
    return sendSuccess(res, 200, 'ورود با موفقیت انجام شد.', { user: result.user, accessToken: result.tokens.accessToken });
  }

  async logout(req: AuthenticatedRequest, res: Response): Promise<Response> {
    if (req.user?.id) {
      await authService.logout(req.user.id, requestContext(req));
    }
    clearRefreshCookie(res);
    return sendSuccess(res, 200, 'خروج با موفقیت انجام شد.');
  }

  async refresh(req: Request, res: Response): Promise<Response> {
    const cfg = getConfig();
    const refreshToken = req.cookies?.[cfg.jwt.refreshCookieName] || req.body.refreshToken;
    if (!refreshToken) {
      throw new AuthError(401, 'نشست معتبر نیست.');
    }
    const tokens = await authService.refresh(refreshToken, requestContext(req));
    setRefreshCookie(res, tokens.refreshToken);
    return sendSuccess(res, 200, 'نشست با موفقیت تمدید شد.', { accessToken: tokens.accessToken });
  }

  async changePassword(req: AuthenticatedRequest, res: Response): Promise<Response> {
    await authService.changePassword(req.user!.id, req.body.currentPassword, req.body.newPassword, requestContext(req));
    clearRefreshCookie(res);
    return sendSuccess(res, 200, 'رمز عبور با موفقیت تغییر کرد.');
  }

  async forgotPassword(req: Request, res: Response): Promise<Response> {
    await authService.forgotPassword(req.body.identifier, requestContext(req));
    return sendSuccess(res, 200, 'در صورت وجود حساب، راهنمای بازیابی ارسال می‌شود.');
  }

  async resetPassword(req: Request, res: Response): Promise<Response> {
    await authService.resetPassword(req.body.identifier, req.body.token, req.body.newPassword, requestContext(req));
    return sendSuccess(res, 200, 'رمز عبور با موفقیت بازنشانی شد.');
  }

  async me(req: AuthenticatedRequest, res: Response): Promise<Response> {
    const user = await authService.getMe(req.user!.id);
    return sendSuccess(res, 200, 'اطلاعات کاربر دریافت شد.', { user });
  }
}

export const authController = new AuthController();
