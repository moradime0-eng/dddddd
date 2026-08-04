import { Component, inject, signal, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, Router } from '@angular/router';
import { MatCardModule } from '@angular/material/card';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { PaymentService, Transaction } from '../payment.service';

@Component({
  selector: 'app-payment-result',
  standalone: true,
  imports: [
    CommonModule,
    MatCardModule,
    MatButtonModule,
    MatIconModule,
    MatProgressSpinnerModule,
  ],
  styles: [`
    :host { display: block; direction: rtl; min-height: 100vh; background: #f0f4f8; }
    .result-container {
      display: flex; justify-content: center; align-items: center;
      min-height: 100vh; padding: 24px;
    }
    .result-card {
      max-width: 520px; width: 100%; border-radius: 20px;
      box-shadow: 0 8px 40px rgba(0,0,0,0.08); overflow: hidden;
    }
    .card-header {
      padding: 40px 32px 32px; text-align: center;
    }
    .card-header.success { background: linear-gradient(135deg, #e8f5e9, #f1f8e9); }
    .card-header.failed { background: linear-gradient(135deg, #fce4ec, #fff3e0); }
    .card-header.canceled { background: linear-gradient(135deg, #eceff1, #f5f5f5); }
    .status-icon {
      width: 80px; height: 80px; border-radius: 50%;
      display: flex; align-items: center; justify-content: center;
      margin: 0 auto 20px; font-size: 40px;
    }
    .status-icon.success { background: #00c853; color: white; }
    .status-icon.failed { background: #ff5252; color: white; }
    .status-icon.canceled { background: #9e9e9e; color: white; }
    .status-title {
      font-size: 1.6rem; font-weight: 800; margin-bottom: 8px;
    }
    .status-title.success { color: #2e7d32; }
    .status-title.failed { color: #c62828; }
    .status-title.canceled { color: #616161; }
    .status-subtitle { color: #64748b; font-size: 0.95rem; }
    .card-body { padding: 24px 32px; }
    .info-grid { display: flex; flex-direction: column; gap: 16px; }
    .info-row {
      display: flex; justify-content: space-between; align-items: center;
      padding: 14px 16px; background: #f8fafc; border-radius: 12px;
      border: 1px solid #e8ecf1;
    }
    .info-label {
      font-size: 0.8rem; font-weight: 600; color: #64748b;
      text-transform: uppercase; letter-spacing: 0.04em;
    }
    .info-value {
      font-size: 0.95rem; font-weight: 700; color: #0f172a;
      text-align: left; direction: ltr; word-break: break-all;
    }
    .info-value.amount { color: #00a86b; font-size: 1.1rem; }
    .info-value.status-badge {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 4px 12px; border-radius: 20px; font-size: 0.8rem;
      direction: rtl;
    }
    .info-value.status-badge.success { background: #e8f5e9; color: #2e7d32; }
    .info-value.status-badge.failed { background: #fce4ec; color: #c62828; }
    .info-value.status-badge.canceled { background: #eceff1; color: #616161; }
    .info-value.status-badge.pending { background: #fff3e0; color: #e65100; }
    .card-actions {
      display: flex; gap: 12px; padding: 20px 32px 28px;
      justify-content: center;
    }
    .card-actions button { min-width: 140px; }
    .loading-container {
      display: flex; flex-direction: column; align-items: center;
      justify-content: center; min-height: 60vh; gap: 16px;
    }
    .loading-text { color: #64748b; font-size: 0.95rem; }
    .error-container {
      display: flex; flex-direction: column; align-items: center;
      justify-content: center; min-height: 60vh; gap: 16px;
    }
    .error-text { color: #c62828; font-size: 1rem; font-weight: 600; }
    .sandbox-badge {
      display: inline-block; background: #ff9800; color: white;
      padding: 4px 14px; border-radius: 20px; font-size: 0.75rem;
      font-weight: 600; margin-bottom: 16px;
    }
    .refund-note {
      text-align: center; color: #94a3b8; font-size: 0.8rem;
      padding: 0 32px 24px;
    }
  `],
  template: `
    @if (loading()) {
      <div class="loading-container">
        <mat-spinner diameter="48"></mat-spinner>
        <span class="loading-text">در حال بارگذاری نتیجه پرداخت...</span>
      </div>
    } @else if (error()) {
      <div class="result-container">
        <mat-card class="result-card">
          <div class="card-header failed">
            <div class="status-icon failed">✕</div>
            <h1 class="status-title failed">خطا در دریافت اطلاعات</h1>
            <p class="status-subtitle">{{ error() }}</p>
          </div>
          <div class="card-actions">
            <button mat-flat-button color="primary" (click)="goBack()">
              <mat-icon>arrow_forward</mat-icon> بازگشت
            </button>
          </div>
        </mat-card>
      </div>
    } @else if (tx()) {
      <div class="result-container">
        <mat-card class="result-card">
          <div class="card-header" [class]="statusClass()">
            <span class="sandbox-badge">محیط آزمایشی</span>
            <div class="status-icon" [class]="statusClass()">
              {{ statusIcon() }}
            </div>
            <h1 class="status-title" [class]="statusClass()">{{ statusTitle() }}</h1>
            <p class="status-subtitle">{{ statusMessage() }}</p>
          </div>

          <div class="card-body">
            <div class="info-grid">
              <div class="info-row">
                <span class="info-label">شناسه پرداخت</span>
                <span class="info-value">{{ tx()!.authority }}</span>
              </div>
              <div class="info-row">
                <span class="info-label">شماره مرجع</span>
                <span class="info-value">{{ tx()!.referenceNumber || '—' }}</span>
              </div>
              <div class="info-row">
                <span class="info-label">مبلغ</span>
                <span class="info-value amount">{{ tx()!.amount | number }} ریال</span>
              </div>
              <div class="info-row">
                <span class="info-label">درگاه</span>
                <span class="info-value">{{ tx()!.gatewayId }}</span>
              </div>
              <div class="info-row">
                <span class="info-label">وضعیت تراکنش</span>
                <span class="info-value status-badge" [class]="statusClass()">
                  {{ statusIcon() }} {{ statusTitle() }}
                </span>
              </div>
              @if (tx()!.paidAt) {
                <div class="info-row">
                  <span class="info-label">تاریخ پرداخت</span>
                  <span class="info-value">{{ tx()!.paidAt | date:'medium' }}</span>
                </div>
              }
            </div>
          </div>

          <div class="card-actions">
            <button mat-stroked-button (click)="goBack()">
              <mat-icon>arrow_forward</mat-icon> بازگشت
            </button>
            <button mat-stroked-button disabled>
              <mat-icon>download</mat-icon> دانلود رسید
            </button>
          </div>

          <p class="refund-note">رسید پرداخت شما ذخیره شده و قابل پیگیری است.</p>
        </mat-card>
      </div>
    }
  `,
})
export class PaymentResult implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly paymentService = inject(PaymentService);

  readonly loading = signal(true);
  readonly error = signal('');
  readonly tx = signal<Transaction | null>(null);
  readonly queryStatus = signal('');

  ngOnInit(): void {
    this.route.queryParams.subscribe((params) => {
      const authority = params['authority'];
      const status = params['status'] || '';
      this.queryStatus.set(status);

      if (!authority) {
        this.loading.set(false);
        this.error.set('شناسه پرداخت یافت نشد.');
        return;
      }

      this.fetchTransaction(authority);
    });
  }

  private fetchTransaction(authority: string): void {
    this.paymentService.getByAuthority(authority).subscribe({
      next: (res) => {
        this.tx.set(res.data);
        this.loading.set(false);
      },
      error: () => {
        // Fallback: construct minimal data from query params
        this.tx.set({
          _id: '',
          merchantId: '',
          gatewayId: 'dummy',
          authority,
          amount: 0,
          status: this.queryStatus() === 'success' ? 'VERIFIED' : this.queryStatus() === 'canceled' ? 'CANCELED' : 'FAILED',
          callbackUrl: '',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
        this.loading.set(false);
      },
    });
  }

  statusClass(): string {
    const s = this.tx()?.status;
    if (s === 'VERIFIED' || s === 'SUCCESS') return 'success';
    if (s === 'CANCELED') return 'canceled';
    return 'failed';
  }

  statusIcon(): string {
    const s = this.tx()?.status;
    if (s === 'VERIFIED' || s === 'SUCCESS') return '✓';
    if (s === 'CANCELED') return '⛔';
    return '✕';
  }

  statusTitle(): string {
    const s = this.tx()?.status;
    if (s === 'VERIFIED') return 'پرداخت موفق (تایید شده)';
    if (s === 'SUCCESS') return 'پرداخت موفق';
    if (s === 'CANCELED') return 'پرداخت لغو شد';
    return 'پرداخت ناموفق';
  }

  statusMessage(): string {
    const s = this.tx()?.status;
    if (s === 'VERIFIED') return 'تراکنش شما با موفقیت تایید و ثبت شد.';
    if (s === 'SUCCESS') return 'تراکنش شما با موفقیت انجام شد.';
    if (s === 'CANCELED') return 'شما از پرداخت انصراف دادید.';
    return 'پرداخت با خطا مواجه شد.';
  }

  goBack(): void {
    this.router.navigate(['/transactions']);
  }
}
