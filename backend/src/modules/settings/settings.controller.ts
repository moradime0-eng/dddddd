import { Request, Response } from 'express';
import { sendSuccess } from '../../shared/api-response';
import { SettingsModel } from './settings.model';

export class SettingsController {
  async get(_req: Request, res: Response): Promise<Response> {
    const doc = await SettingsModel.findOne();
    return sendSuccess(res, 200, 'تنظیمات دریافت شد.', { settings: doc });
  }

  async upsert(req: Request, res: Response): Promise<Response> {
    const update = req.body;
    const doc = await SettingsModel.findOneAndUpdate({}, update, { upsert: true, new: true, setDefaultsOnInsert: true });
    return sendSuccess(res, 200, 'تنظیمات ذخیره شد.', { settings: doc });
  }
}

export const settingsController = new SettingsController();
