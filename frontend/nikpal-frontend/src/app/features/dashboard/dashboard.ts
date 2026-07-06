import { Component } from '@angular/core';
import { MatIconModule } from '@angular/material/icon';

import { AppCard } from '../../shared/components/app-card/app-card';
import { EmptyState } from '../../shared/components/empty-state/empty-state';
import { StatCard } from '../../shared/components/stat-card/stat-card';
import { StatusBadge } from '../../shared/components/status-badge/status-badge';

@Component({
  selector: 'app-dashboard',
  standalone: true,
  imports: [MatIconModule, AppCard, EmptyState, StatCard, StatusBadge],
  template: `
    <section class="dashboard-hero">
      <div class="dashboard-hero__content">
        <app-status-badge label="پیش‌نمایش رابط کاربری" variant="success"></app-status-badge>
        <h2>به پنل مدیریت نیک‌پال خوش آمدید</h2>
        <p>این نسخه برای بازبینی تجربه کاربری، معماری صفحات و سیستم طراحی آماده شده است.</p>
      </div>
      <div class="dashboard-hero__visual" aria-hidden="true">
        <span></span>
        <strong>NP</strong>
      </div>
    </section>

    <section class="stats-grid">
      <app-stat-card icon="trending_up" value="۱۲۳۴" label="تراکنش‌های امروز"></app-stat-card>
      <app-stat-card icon="storefront" value="۸۹" label="پذیرنده فعال"></app-stat-card>
      <app-stat-card icon="verified" value="۹۹.۸٪" label="در دسترس بودن"></app-stat-card>
      <app-stat-card icon="request_quote" value="۳۲" label="درخواست تسویه"></app-stat-card>
    </section>

    <section class="dashboard-grid dashboard-grid--primary">
      <app-card title="نمای عملیاتی" subtitle="داده‌ها نمایشی هستند و برای بررسی UI استفاده می‌شوند.">
        <div class="chart-card">
          <div class="chart-card__bars">
            <span style="height: 42%"></span>
            <span style="height: 64%"></span>
            <span style="height: 52%"></span>
            <span style="height: 78%"></span>
            <span style="height: 68%"></span>
            <span style="height: 90%"></span>
            <span style="height: 74%"></span>
          </div>
          <div>
            <strong>روند سلامت پرداخت‌ها</strong>
            <p>نمودار نمایشی برای فاز طراحی</p>
          </div>
        </div>
      </app-card>

      <app-card title="وضعیت سامانه" subtitle="شاخص‌های نمایشی">
        <div class="health-list">
          <div><span></span><strong>درگاه پرداخت</strong><small>پایدار</small></div>
          <div><span></span><strong>صف تسویه</strong><small>آماده پردازش</small></div>
          <div><span></span><strong>وب‌هوک‌ها</strong><small>در انتظار اتصال</small></div>
        </div>
      </app-card>
    </section>

    <section class="dashboard-grid">
      <app-card title="آخرین تراکنش‌ها" subtitle="نمایش نمونه">
        <app-empty-state title="اطلاعاتی برای نمایش وجود ندارد." description="این بخش برای اتصال داده‌ها در فاز بعد آماده است."></app-empty-state>
      </app-card>

      <app-card title="آخرین پذیرندگان" subtitle="نمایش نمونه">
        <app-empty-state title="پذیرنده‌ای ثبت نشده است." description="پذیرندگان آینده در اینجا نمایش داده می‌شوند."></app-empty-state>
      </app-card>
    </section>
  `,
  styles: [
    `:host { display: block; }`,
    `.dashboard-hero { position: relative; display: grid; grid-template-columns: 1fr auto; align-items: center; gap: 22px; margin-bottom: 18px; padding: 28px; overflow: hidden; border: 1px solid #dfe8ee; border-radius: 28px; background: linear-gradient(135deg, #0f172a 0%, #173153 52%, #00a86b 140%); color: white; box-shadow: 0 22px 56px rgba(15, 23, 42, 0.14); }`,
    `.dashboard-hero::after { position: absolute; inset: auto -80px -120px auto; width: 280px; height: 280px; border-radius: 50%; background: rgba(255, 255, 255, 0.08); content: ''; }`,
    `.dashboard-hero__content { position: relative; z-index: 1; max-width: 680px; }`,
    `.dashboard-hero h2 { margin: 16px 0 8px; font-size: clamp(1.55rem, 2.6vw, 2.35rem); line-height: 1.45; }`,
    `.dashboard-hero p { margin: 0; color: rgba(255, 255, 255, 0.72); font-size: 1rem; }`,
    `.dashboard-hero__visual { position: relative; z-index: 1; display: grid; place-items: center; width: 126px; height: 126px; border-radius: 36px; background: rgba(255, 255, 255, 0.12); }`,
    `.dashboard-hero__visual span { position: absolute; width: 82px; height: 82px; border-radius: 26px; background: #00a86b; transform: rotate(12deg); }`,
    `.dashboard-hero__visual strong { position: relative; font-size: 2rem; font-weight: 900; }`,
    `.stats-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px; margin-bottom: 18px; }`,
    `.dashboard-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; margin-bottom: 16px; }`,
    `.dashboard-grid--primary { grid-template-columns: 1.35fr 0.85fr; }`,
    `.chart-card { min-height: 280px; display: grid; grid-template-rows: 1fr auto; gap: 18px; padding: 20px; border-radius: 20px; background: linear-gradient(135deg, #ecfdf5 0%, #f8fafc 100%); }`,
    `.chart-card__bars { display: flex; align-items: end; gap: 12px; min-height: 180px; padding: 18px; }`,
    `.chart-card__bars span { flex: 1; min-width: 22px; border-radius: 999px 999px 8px 8px; background: linear-gradient(180deg, #00a86b, #86efac); box-shadow: 0 12px 24px rgba(0, 168, 107, 0.16); }`,
    `.chart-card strong { color: #14213d; }`,
    `.chart-card p { margin: 4px 0 0; color: #64748b; }`,
    `.health-list { display: grid; gap: 12px; }`,
    `.health-list div { display: grid; grid-template-columns: auto 1fr auto; align-items: center; gap: 10px; padding: 14px; border: 1px solid #dfe8ee; border-radius: 16px; background: #f8fafc; }`,
    `.health-list span { width: 10px; height: 10px; border-radius: 50%; background: #00a86b; box-shadow: 0 0 0 6px rgba(0, 168, 107, 0.12); }`,
    `.health-list strong { color: #14213d; }`,
    `.health-list small { color: #64748b; }`,
    `@media (max-width: 1100px) { .stats-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } .dashboard-grid, .dashboard-grid--primary { grid-template-columns: 1fr; } }`,
    `@media (max-width: 720px) { .dashboard-hero { grid-template-columns: 1fr; } .dashboard-hero__visual { display: none; } .stats-grid { grid-template-columns: 1fr; } }`
  ]
})
export class Dashboard {}
