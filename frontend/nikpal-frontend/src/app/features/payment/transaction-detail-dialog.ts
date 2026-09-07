import { CommonModule } from '@angular/common';
import { Component, Inject, ChangeDetectionStrategy, OnInit } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatDialogModule, MatDialogRef, MAT_DIALOG_DATA } from '@angular/material/dialog';
import { MatIconModule } from '@angular/material/icon';
import { MatSnackBar, MatSnackBarModule } from '@angular/material/snack-bar';
import { TranslatePipe } from '@ngx-translate/core';
import { PaymentEvent, PaymentService, ProviderError, Transaction } from './payment.service';

export interface TransactionDetailData {
  transaction: Transaction;
}

interface ProviderDiagnostic {
  provider?: string;
  method?: string;
  httpStatus?: number;
  providerCode?: string;
  providerMessage?: string;
  timestamp?: string;
  durationMs?: number;
  errorMessage?: string;
  errorCategory?: string;
  errorType?: string;
  rawResponse?: unknown;
  parsedResponse?: unknown;
  providerError?: unknown;
}

@Component({
  selector: 'app-transaction-detail-dialog',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    CommonModule, MatButtonModule, MatDialogModule,
    MatIconModule, MatSnackBarModule, TranslatePipe,
  ],
  styles: [`
    :host { display: block; direction: rtl; }
    .dialog-header {
      display: flex; justify-content: space-between; align-items: center; gap: 12px;
      padding: 20px 24px 8px;
    }
    .dialog-title {
      display: flex; align-items: center; gap: 12px;
      font-size: 1.3rem; font-weight: 800; color: #0f172a;
    }
    .dialog-title mat-icon { color: #00a86b; font-size: 28px; width: 28px; height: 28px; }
    .dialog-content { padding: 8px 24px 16px; }
    .summary-grid {
      display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; margin-bottom: 16px;
    }
    .summary-item {
      background: linear-gradient(135deg, #f8fafc, #f1f5f9); border-radius: 16px; padding: 16px; border: 1px solid #e2e8f0;
    }
    .summary-label { display: block; font-size: 0.7rem; font-weight: 700; color: #64748b; letter-spacing: 0.04em; margin-bottom: 8px; }
    .summary-value { display: block; font-size: 1.05rem; font-weight: 700; color: #0f172a; word-break: break-word; }
    .metric-amount { color: #059669; }
    .status-chip {
      display: inline-block; font-size: 0.72rem; font-weight: 700; padding: 6px 12px; border-radius: 999px;
      margin-top: 4px;
    }
    .status-CREATED { background: #e2e8f0; color: #334155; }
    .status-PENDING { background: #fff7ed; color: #c2410c; }
    .status-SUCCESS { background: #dcfce7; color: #166534; }
    .status-FAILED { background: #fee2e2; color: #b91c1c; }
    .status-CANCELED { background: #f3e8ff; color: #7e22ce; }
    .status-VERIFIED { background: #dbeafe; color: #1d4ed8; }
    .card {
      background: #fff; border: 1px solid #e2e8f0; border-radius: 16px; padding: 16px; margin-bottom: 16px;
      box-shadow: 0 1px 0 rgba(15, 23, 42, 0.02);
    }
    .card-title { margin: 0 0 12px; font-size: 1rem; font-weight: 800; color: #0f172a; }
    .info-grid { display: grid; gap: 12px; }
    .info-row {
      display: flex; flex-direction: column; gap: 4px; background: #f8fafc; border-radius: 12px; border: 1px solid #e8ecf1; padding: 12px;
    }
    .info-label { font-size: 0.72rem; font-weight: 700; color: #64748b; letter-spacing: 0.06em; }
    .info-value { font-size: 0.92rem; font-weight: 600; color: #0f172a; word-break: break-word; }
    .mono { font-family: monospace; font-size: 0.82rem; }
    .url { color: #2563eb; font-family: monospace; font-size: 0.8rem; }
    .timeline { display: flex; flex-direction: column; gap: 10px; }
    .timeline-item {
      position: relative; padding: 12px 12px 12px 16px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; margin-inline-start: 8px;
    }
    .timeline-item::before {
      content: ''; position: absolute; inset-inline-start: -8px; top: 18px; width: 10px; height: 10px; border-radius: 50%; background: #00a86b; box-shadow: 0 0 0 3px #dcfce7;
    }
    .timeline-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 0.78rem; color: #475569; margin-bottom: 6px; }
    .timeline-title { font-weight: 700; color: #0f172a; }
    .timeline-body { font-size: 0.8rem; color: #475569; line-height: 1.6; }
    .technical {
      width: 100%; border-radius: 10px; border: 1px solid #e2e8f0; background: #0f172a; color: #e2e8f0; font-size: 0.74rem;
      overflow: auto; max-height: 220px; padding: 12px; line-height: 1.6; font-family: monospace; white-space: pre-wrap;
    }
    .empty { color: #64748b; font-size: 0.9rem; padding: 12px 0; }
    .error-card { border-color: #fecaca; background: #fffafa; }
    .error-title { display: flex; align-items: center; gap: 8px; color: #b91c1c; }
    .error-title mat-icon { font-size: 20px; width: 20px; height: 20px; }
    .error-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
    .error-field { display: flex; flex-direction: column; gap: 3px; }
    .error-field label { color: #9f1239; font-size: 0.72rem; font-weight: 700; }
    .error-field span { color: #450a0a; font-weight: 700; word-break: break-word; }
    .technical-toggle { display: flex; align-items: center; gap: 8px; cursor: pointer; color: #0f766e; font-weight: 700; }
    .technical-toggle mat-icon { font-size: 20px; width: 20px; height: 20px; }
    .technical-content { margin-top: 14px; }
    .technical-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; margin-bottom: 14px; }
    .technical-field { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 10px; }
    .technical-field label { display: block; color: #64748b; font-size: 0.7rem; font-weight: 700; margin-bottom: 4px; }
    .technical-field span { color: #0f172a; font-family: monospace; font-size: 0.78rem; word-break: break-word; }
    .technical-subtitle { color: #334155; font-size: 0.78rem; font-weight: 800; margin: 12px 0 6px; }
    .dialog-actions {
      display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; padding: 0 24px 20px;
    }
    .dialog-actions button { min-width: 110px; }
    @media (max-width: 480px) {
      .summary-grid { grid-template-columns: 1fr; }
      .error-grid, .technical-grid { grid-template-columns: 1fr; }
      .dialog-actions { flex-direction: column; }
      .dialog-actions button { width: 100%; }
    }
  `],
  template: `
    <div class="dialog-header">
      <div class="dialog-title">
        <mat-icon>receipt_long</mat-icon>
        <span>{{ 'payment.detail.title' | translate }}</span>
      </div>
      <button mat-icon-button (click)="copyUrl()" *ngIf="tx.paymentUrl" aria-label="copy payment url">
        <mat-icon>content_copy</mat-icon>
      </button>
    </div>

    <div class="dialog-content">
      <div class="summary-grid">
        <div class="summary-item">
          <span class="summary-label">{{ 'payment.detail.amount' | translate }}</span>
          <span class="summary-value metric-amount">{{ tx.amount | number }} {{ 'common.rial' | translate }}</span>
        </div>
        <div class="summary-item">
          <span class="summary-label">{{ 'payment.detail.status' | translate }}</span>
          <span class="status-chip" [ngClass]="'status-' + tx.status">{{ 'payment.status.' + tx.status | translate }}</span>
        </div>
      </div>

      @if (providerError) {
        <div class="card error-card">
          <h3 class="card-title error-title"><mat-icon>report_problem</mat-icon>{{ 'payment.detail.bankError' | translate }}</h3>
          <div class="error-grid">
            <div class="error-field"><label>{{ 'payment.detail.bank' | translate }}</label><span>{{ providerName }}</span></div>
            <div class="error-field"><label>{{ 'payment.detail.code' | translate }}</label><span>{{ providerError.code || '—' }}</span></div>
            <div class="error-field"><label>{{ 'payment.detail.message' | translate }}</label><span>{{ providerError.message || diagnostic.providerMessage || '—' }}</span></div>
            <div class="error-field"><label>{{ 'payment.detail.type' | translate }}</label><span>{{ errorCategoryLabel(providerError.category) }}</span></div>
            <div class="error-field"><label>{{ 'payment.detail.time' | translate }}</label><span>{{ (providerError.timestamp || diagnostic.timestamp) | date:'yyyy/MM/dd HH:mm:ss' }}</span></div>
          </div>
        </div>
      }

      <div class="card">
        <h3 class="card-title">{{ 'payment.detail.summary' | translate }}</h3>
        <div class="info-grid">
          <div class="info-row">
            <span class="info-label">{{ 'payment.detail.authority' | translate }}</span>
            <span class="info-value mono">{{ tx.authority }}</span>
          </div>
          <div class="info-row">
            <span class="info-label">{{ 'payment.detail.merchant' | translate }}</span>
            <span class="info-value mono">{{ tx.merchantId }}</span>
          </div>
          <div class="info-row">
            <span class="info-label">{{ 'payment.detail.gateway' | translate }}</span>
            <span class="info-value mono">{{ tx.gatewayId }}</span>
          </div>
          @if (tx.description) {
            <div class="info-row">
              <span class="info-label">{{ 'payment.detail.description' | translate }}</span>
              <span class="info-value">{{ tx.description }}</span>
            </div>
          }
          @if (tx.referenceNumber) {
            <div class="info-row">
              <span class="info-label">{{ 'payment.detail.referenceNumber' | translate }}</span>
              <span class="info-value mono">{{ tx.referenceNumber }}</span>
            </div>
          }
          @if (tx.gatewayTrackingCode) {
            <div class="info-row">
              <span class="info-label">{{ 'payment.detail.trackingCode' | translate }}</span>
              <span class="info-value mono">{{ tx.gatewayTrackingCode }}</span>
            </div>
          }
        </div>
      </div>

      <div class="card">
        <h3 class="card-title">{{ 'payment.detail.communication' | translate }}</h3>
        <div class="info-grid">
          @if (tx.paymentUrl) {
            <div class="info-row">
              <span class="info-label">{{ 'payment.detail.paymentUrl' | translate }}</span>
              <span class="info-value url">{{ tx.paymentUrl }}</span>
            </div>
          }
          <div class="info-row">
            <span class="info-label">{{ 'payment.detail.callbackUrl' | translate }}</span>
            <span class="info-value url">{{ tx.callbackUrl }}</span>
          </div>
          <div class="info-row">
            <span class="info-label">{{ 'payment.detail.createdAt' | translate }}</span>
            <span class="info-value">{{ tx.createdAt | date:'yyyy/MM/dd HH:mm:ss' }}</span>
          </div>
          @if (tx.paidAt) {
            <div class="info-row">
              <span class="info-label">{{ 'payment.detail.paidAt' | translate }}</span>
              <span class="info-value">{{ tx.paidAt | date:'yyyy/MM/dd HH:mm:ss' }}</span>
            </div>
          }
        </div>
      </div>

      <div class="card">
        <h3 class="card-title">{{ 'payment.detail.timeline' | translate }}</h3>
        @if (events.length > 0) {
          <div class="timeline">
            @for (event of events; track event._id || event.createdAt || event.eventType) {
              <div class="timeline-item">
                <div class="timeline-head">
                  <span class="timeline-title">{{ eventLabel(event.eventType) }}</span>
                  <span>{{ event.createdAt | date:'yyyy/MM/dd HH:mm:ss' }}</span>
                </div>
                <div class="timeline-body">
                  @if (event.status) {
                    <div>{{ 'payment.detail.status' | translate }}: {{ event.status }}</div>
                  }
                  @if (event.providerMessage || event.errorMessage) {
                    <div>{{ event.providerMessage || event.errorMessage }}</div>
                  }
                  @if (event.providerCode) {
                    <div>{{ 'payment.detail.providerCode' | translate }}: {{ event.providerCode }}</div>
                  }
                </div>
              </div>
            }
          </div>
        } @else {
          <div class="empty">{{ 'payment.detail.emptyTimeline' | translate }}</div>
        }
      </div>

      <div class="card">
        <details>
          <summary class="technical-toggle"><mat-icon>code</mat-icon>{{ 'payment.detail.viewTechnical' | translate }}</summary>
          <div class="technical-content">
            <div class="technical-grid">
              <div class="technical-field"><label>Provider</label><span>{{ providerName }}</span></div>
              <div class="technical-field"><label>Method</label><span>{{ diagnostic.method || '—' }}</span></div>
              <div class="technical-field"><label>HTTP Status</label><span>{{ diagnostic.httpStatus || '—' }}</span></div>
              <div class="technical-field"><label>Provider Code</label><span>{{ diagnostic.providerCode || providerError?.code || '—' }}</span></div>
              <div class="technical-field"><label>Provider Message</label><span>{{ diagnostic.providerMessage || providerError?.message || '—' }}</span></div>
              <div class="technical-field"><label>Timestamp</label><span>{{ diagnostic.timestamp | date:'yyyy/MM/dd HH:mm:ss' }}</span></div>
              <div class="technical-field"><label>Duration</label><span>{{ diagnostic.durationMs || providerError?.durationMs || '—' }} ms</span></div>
            </div>
            <div class="technical-subtitle">Parsed Response</div>
            <pre class="technical">{{ parsedResponse }}</pre>
            <div class="technical-subtitle">Raw Response</div>
            <pre class="technical">{{ rawResponse || '—' }}</pre>
          </div>
        </details>
      </div>
    </div>

    <div class="dialog-actions">
      @if (tx.paymentUrl) {
        <button mat-stroked-button (click)="copyUrl()">
          <mat-icon>content_copy</mat-icon> {{ 'common.copy' | translate }}
        </button>
      }
      @if (tx.status === 'SUCCESS') {
        <button mat-raised-button color="primary" (click)="verify()">
          <mat-icon>verified</mat-icon> {{ 'payment.detail.verify' | translate }}
        </button>
      }
      <button mat-button (click)="dialogRef.close()">{{ 'common.close' | translate }}</button>
    </div>
  `
})
export class TransactionDetailDialog implements OnInit {
  events: PaymentEvent[] = [];
  technicalPayload = '';

  constructor(
    public dialogRef: MatDialogRef<TransactionDetailDialog>,
    @Inject(MAT_DIALOG_DATA) public data: TransactionDetailData,
    private paymentService: PaymentService,
    private snack: MatSnackBar,
  ) {}

  ngOnInit(): void {
    this.technicalPayload = JSON.stringify({ transaction: this.tx, events: this.events }, null, 2);
    this.loadEvents();
  }

  get tx(): Transaction {
    return this.data.transaction;
  }

  eventLabel(eventType: string): string {
    const map: Record<string, string> = {
      PAYMENT_CREATED: 'ایجاد تراکنش',
      PAYMENT_REQUEST_SENT: 'ارسال درخواست پرداخت',
      PAYMENT_REQUEST_SUCCESS: 'تأیید درخواست پرداخت',
      PAYMENT_REQUEST_FAILED: 'خطا در درخواست پرداخت',
      REDIRECT_STARTED: 'شروع انتقال به درگاه',
      CALLBACK_RECEIVED: 'دریافت بازگشت',
      CALLBACK_FAILED: 'خطای بازگشت',
      CALLBACK_INVALID: 'بازگشت نامعتبر',
      VERIFY_REQUEST_SENT: 'ارسال درخواست تأیید',
      VERIFY_SUCCESS: 'تأیید موفق',
      VERIFY_FAILED: 'تأیید ناموفق',
      PAYMENT_SUCCESS: 'پرداخت موفق',
      PAYMENT_FAILED: 'پرداخت ناموفق',
      PAYMENT_CANCELLED: 'پرداخت لغو شده',
      PAYMENT_EXPIRED: 'پرداخت منقضی شده',
    };
    return map[eventType] ?? eventType;
  }

  private loadEvents(): void {
    this.paymentService.listPaymentEvents(this.tx._id).subscribe({
      next: (res) => {
        this.events = [...(res.data ?? [])].sort((a, b) => {
          const aTime = new Date(a.createdAt ?? 0).getTime();
          const bTime = new Date(b.createdAt ?? 0).getTime();
          return aTime - bTime;
        });
        this.technicalPayload = JSON.stringify({ transaction: this.tx, events: this.events }, null, 2);
      },
      error: () => {
        this.events = [];
      },
    });
  }

  get diagnostic(): ProviderDiagnostic {
    const event = [...this.events].reverse().find((candidate) => {
      const metadata = candidate.metadata ?? {};
      return candidate.errorMessage || metadata['providerError'] || metadata['rawResponse'] || metadata['communicationLog'];
    });
    const metadata = event?.metadata ?? {};
    const details = this.asRecord(metadata['details']);
    const log = this.asRecord(metadata['communicationLog'] ?? details['communicationLog']);
    return {
      ...metadata,
      ...details,
      ...log,
      provider: event?.provider ?? log['provider'],
      providerCode: metadata['providerStatusCode'] ?? details['statusCode'] ?? log['providerStatusCode'] ?? metadata['providerCode'],
      providerMessage: metadata['providerMessage'] ?? details['providerMessage'] ?? log['providerMessage'],
      rawResponse: metadata['rawResponse'] ?? details['rawResponse'] ?? log['rawResponse'],
      parsedResponse: metadata['parsedResponse'] ?? details['parsedResponse'] ?? log['parsedResponse'],
      timestamp: log['timestamp'] ?? event?.createdAt,
    } as ProviderDiagnostic;
  }

  get providerError(): ProviderError | undefined {
    const error = this.asRecord(this.diagnostic.providerError);
    if (Object.keys(error).length > 0) return error as ProviderError;
    if (this.diagnostic.providerCode || this.diagnostic.errorMessage) {
      return {
        category: this.diagnostic.errorCategory ?? this.diagnostic.errorType ?? 'PROVIDER_ERROR',
        code: this.diagnostic.providerCode,
        message: this.diagnostic.providerMessage ?? this.diagnostic.errorMessage,
        timestamp: this.diagnostic.timestamp,
        durationMs: this.diagnostic.durationMs,
      };
    }
    return undefined;
  }

  get providerName(): string {
    const names: Record<string, string> = { mellat: 'ملت', dummy: 'آزمایشی', parsian: 'پارسیان' };
    const provider = String(this.diagnostic.provider ?? '').toLowerCase();
    return names[provider] ?? (provider || '—');
  }

  get rawResponse(): string {
    return this.maskSensitiveText(String(this.diagnostic.rawResponse ?? ''));
  }

  get parsedResponse(): string {
    const parsed = this.diagnostic.parsedResponse ?? {
      providerCode: this.diagnostic.providerCode,
      providerMessage: this.diagnostic.providerMessage,
    };
    return this.maskSensitiveText(typeof parsed === 'string' ? parsed : JSON.stringify(parsed, null, 2));
  }

  errorCategoryLabel(category: string): string {
    const labels: Record<string, string> = {
      PROVIDER_ERROR: 'خطای PSP', NETWORK_ERROR: 'خطای شبکه', SOAP_ERROR: 'خطای SOAP',
      APPLICATION_ERROR: 'خطای برنامه', VALIDATION_ERROR: 'خطای اعتبارسنجی',
    };
    return labels[category] ?? `وضعیت: ${category}`;
  }

  private asRecord(value: unknown): Record<string, any> {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};
  }

  private maskSensitiveText(value: string): string {
    return value.replace(
      /(<(?:password|userPassword|apiKey|secret|token|authorization|cardNumber|pan|cvv|cvc|pin|privateKey|sessionKey|signature)\b[^>]*>)[\s\S]*?(<\/[^>]+>)/gi,
      '$1********$2',
    );
  }

  copyUrl(): void {
    if (this.tx.paymentUrl) {
      navigator.clipboard.writeText(this.tx.paymentUrl).then(() => {
        this.snack.open('لینک کپی شد', '', { duration: 2000, direction: 'rtl' });
      });
    }
  }

  verify(): void {
    // Emit verify event through dialog result
    this.dialogRef.close({ action: 'verify', authority: this.tx.authority });
  }
}
