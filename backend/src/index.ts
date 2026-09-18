import 'dotenv/config';
import express, { NextFunction, Request, Response } from 'express';
import mongoose from 'mongoose';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import morgan from 'morgan';
import cookieParser from 'cookie-parser';
import mongoSanitize from 'express-mongo-sanitize';
import xss from 'xss-clean';
import { connectDatabase } from './config/database';
// Legacy env stays for backward compatibility in a few places; new code should use getConfig()
import { getConfig } from './platform/config/config';
import { appLog } from './platform/logging/logger';
import { authRouter } from './modules/auth/auth.routes';
import { merchantApiRouter } from './modules/auth/merchant-api.routes';
import { settingsRouter } from './modules/settings/settings.routes';
import { featureFlagsRouter } from './modules/feature-flags/feature-flags.routes';
import { merchantsRouter } from './modules/merchants/merchant.routes';
import { gatewaysRouter } from './modules/gateways/gateway.routes';
import { paymentRouter } from './modules/payment/payment.routes';
import { publicPaymentRouter } from './modules/payment/public-payment.routes';
import { sandboxRouter } from './modules/payment/sandbox.routes';
import { settlementRouter } from './modules/settlements/settlement.routes';
import { merchantPortalRouter } from './modules/merchant-portal/merchant-portal.routes';
import { AuthError } from './modules/auth/auth.service';
import { sendError } from './shared/api-response';
import { cacheService } from './platform/redis/cache';
import { storageProvider } from './platform/storage/storage';
import { scheduler } from './platform/scheduler/scheduler';
import { settlementJob, getSettlementSchedule } from './modules/settlements/settlement.job';

const app = express();
const cfg = getConfig();
const port = cfg.server.port;

app.disable('x-powered-by');
app.use(helmet());
app.use(cors({ origin: cfg.server.corsOrigin, credentials: true }));
app.use(
  rateLimit({
    windowMs: cfg.security.rateLimitWindowMs,
    max: cfg.security.rateLimitMax,
    standardHeaders: true,
    legacyHeaders: false,
  }),
);
app.use(morgan('combined'));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
app.use(mongoSanitize());
app.use(xss());

app.get('/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok', service: 'nikpal-backend' });
});

app.get('/health/database', async (_req: Request, res: Response) => {
  // 0=disconnected, 1=connected, 2=connecting, 3=disconnecting
  const stateNum = mongoose.connection.readyState;
  let stateName: 'disconnected' | 'connected' | 'connecting' | 'disconnecting' | 'unknown' = 'unknown';
  switch (stateNum) {
    case 0: stateName = 'disconnected'; break;
    case 1: stateName = 'connected'; break;
    case 2: stateName = 'connecting'; break;
    case 3: stateName = 'disconnecting'; break;
  }
  const status = stateName === 'connected' ? 'ok' : stateName === 'connecting' ? 'degraded' : 'down';
  res.json({ status, state: stateName });
});

app.get('/health/redis', async (_req: Request, res: Response) => {
  res.json({ status: cacheService.available() ? 'ok' : 'degraded' });
});

app.get('/health/storage', async (_req: Request, res: Response) => {
  // For local storage, assume ok if provider is constructed
  res.json({ status: storageProvider ? 'ok' : 'degraded' });
});

app.get('/health/queue', async (_req: Request, res: Response) => {
  // BullMQ has no cheap ping without redis; mirror redis availability
  res.json({ status: cacheService.available() ? 'ok' : 'degraded' });
});

app.use('/api/auth', authRouter);
app.use('/api/v1/auth', merchantApiRouter);
app.use('/api/settings', settingsRouter);
app.use('/api/feature-flags', featureFlagsRouter);
app.use('/api/merchants', merchantsRouter);
app.use('/api/gateways', gatewaysRouter);
app.use('/api/v1/payment', paymentRouter);
app.use('/api/v1/payments', publicPaymentRouter);
app.use('/api/v1/merchant', merchantPortalRouter);
app.use('/api/v1/settlements', settlementRouter);
app.use('/sandbox', sandboxRouter);

app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  appLog.error(err.message, { stack: err.stack });
  if (err instanceof AuthError) {
    sendError(res, err.statusCode, err.message);
    return;
  }

  sendError(res, 500, 'خطای داخلی سرور.');
});

if (require.main === module) {
  connectDatabase()
    .then(() => {
      app.listen(port, () => {
        appLog.info(`NikPal backend listening on port ${port}`);
        // start scheduler after server is up
        scheduler.start();
        // Register and schedule settlement job dynamically
        getSettlementSchedule()
          .then((schedule) => {
            scheduler.register('prepare_daily_settlements', schedule, settlementJob);
            // Re-start to pick up the new job
            scheduler.start();
          })
          .catch((err) => {
            appLog.error('Failed to get settlement schedule, using default 02:00', { error: err });
            scheduler.register('prepare_daily_settlements', '0 2 * * *', settlementJob);
            scheduler.start();
          });
      });
    })
    .catch((error) => {
      appLog.error('Failed to start backend', { error });
      process.exit(1);
    });
}

export { app };
