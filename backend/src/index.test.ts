import request from 'supertest';
import { app } from './index';
import { bootstrapService } from './modules/auth/bootstrap.service';

describe('NikPal backend API', () => {
  it('returns ok for health check', async () => {
    const response = await request(app).get('/health');

    expect(response.status).toBe(200);
    expect(response.body).toHaveProperty('status', 'ok');
  });

  it('rejects invalid login input consistently', async () => {
    const response = await request(app).post('/api/auth/login').send({ identifier: '', password: '' });

    expect(response.status).toBe(422);
    expect(response.body).toHaveProperty('success', false);
  });

  it('exposes initial setup status', async () => {
    jest.spyOn(bootstrapService, 'isInitialized').mockResolvedValueOnce(false);
    const response = await request(app).get('/api/auth/setup/status');

    expect(response.status).toBe(200);
    expect(response.body.data).toHaveProperty('setupRequired');
  });

  it('validates initial setup input', async () => {
    const response = await request(app).post('/api/auth/setup').send({ username: 'root' });

    expect(response.status).toBe(422);
    expect(response.body).toHaveProperty('success', false);
  });
});
