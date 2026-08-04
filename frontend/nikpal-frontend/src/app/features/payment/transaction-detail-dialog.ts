import { CommonModule } from '@angular/common';
import { Component, Inject, ChangeDetectionStrategy } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatDialogModule, MatDialogRef, MAT_DIALOG_DATA } from '@angular/material/dialog';
import { MatIconModule } from '@angular/material/icon';
import { MatSnackBar, MatSnackBarModule } from '@angular/material/snack-bar';
import { TranslatePipe } from '@ngx-translate/core';
import { Transaction } from './payment.service';

export interface TransactionDetailData {
  transaction: Transaction;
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
    .dialog-title {
      display: flex; align-items: center; gap: 12px;
      font-size: 1.25rem; font-weight: 700; color: #0f172a;
      padding: 20px 24px 0;
    }
    .dialog-title mat-icon { color: #00a86b; font-size: 28px; width: 28px; height: 28px; }
    .dialog-content { padding: 16px 24px; }
    .info-grid { display: grid; gap: 12px; }
    .info-row {
      display: flex; flex-direction: column; gap: 4px;
      padding: 12px; background: #f8fafc; border-radius: 12px;
      border: 1px solid #e8ecf1;
    }
    .info-label {
      font-size: 0.75rem; font-weight: 600; color: #64748b;
      text-transform: uppercase; letter-spacing: 0.05em;
    }
    .info-value {
      font-size: 0.9rem; font-weight: 600; color: #0f172a;
      word-break: break-all;
    }
    .info-value.mono { font-family: monospace; font-size: 0.85rem; }
    .info-value.url { color: #2563eb; font-size: 0.82rem; font-family: monospace; user-select: all; }
    .amount-value { color: #00a86b; font-size: 1.1rem; }
    .status-chip {
      display: inline-block; font-size: 0.75rem; font-weight: 600;
      padding: 4px 12px; border-radius: 20px;
    }
    .status-CREATED { background: #e0e0e0; color: #424242; }
    .status-PENDING { background: #fff3e0; color: #e65100; }
    .status-SUCCESS { background: #e8f5e9; color: #2e7d32; }
    .status-FAILED { background: #ffebee; color: #c62828; }
    .status-CANCELED { background: #f3e5f5; color: #6a1b9a; }
    .status-VERIFIED { background: #e3f2fd; color: #1565c0; }
    .dialog-actions {
      display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end;
      padding: 16px 24px 20px;
    }
    .dialog-actions button { min-width: 100px; }
    @media (max-width: 480px) {
      .dialog-actions { flex-direction: column; }
      .dialog-actions button { width: 100%; }
    }
  `],
  template: `
    <div class="dialog-title">
      <mat-icon>receipt_long</mat-icon>
      <span>{{ 'payment.detail.title' | translate }}</span>
    </div>

    <div class="dialog-content">
      <div class="info-grid">
        <div class="info-row">
          <span class="info-label">{{ 'payment.detail.authority' | translate }}</span>
          <span class="info-value mono">{{ tx.authority }}</span>
        </div>
        <div class="info-row">
          <span class="info-label">{{ 'payment.detail.status' | translate }}</span>
          <span class="status-chip" [ngClass]="'status-' + tx.status">{{ 'payment.status.' + tx.status | translate }}</span>
        </div>
        <div class="info-row">
          <span class="info-label">{{ 'payment.detail.amount' | translate }}</span>
          <span class="info-value amount-value">{{ tx.amount | number }} {{ 'common.rial' | translate }}</span>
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
export class TransactionDetailDialog {
  constructor(
    public dialogRef: MatDialogRef<TransactionDetailDialog>,
    @Inject(MAT_DIALOG_DATA) public data: TransactionDetailData,
    private snack: MatSnackBar,
  ) {}

  get tx(): Transaction {
    return this.data.transaction;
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
