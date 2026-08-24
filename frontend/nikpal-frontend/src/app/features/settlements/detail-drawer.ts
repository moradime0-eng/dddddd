import { Component, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { MatDialogModule, MAT_DIALOG_DATA } from '@angular/material/dialog';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { TranslatePipe } from '@ngx-translate/core';
import { SettlementBatch } from './settlement.service';

export interface DetailDrawerData {
  batch: SettlementBatch;
  merchantName: string;
}

@Component({
  selector: 'app-detail-drawer',
  standalone: true,
  imports: [CommonModule, MatDialogModule, MatButtonModule, MatIconModule, TranslatePipe],
  template: `
    <h2 mat-dialog-title>{{ 'settlement.detail.title' | translate }}</h2>
    <mat-dialog-content>
      <div style="display:flex;flex-direction:column;gap:12px;padding:8px 0">
        <div><strong>{{ 'settlement.detail.merchant' | translate }}:</strong> {{ data.merchantName }}</div>
        <div><strong>{{ 'settlement.detail.date' | translate }}:</strong> {{ data.batch.businessDate }}</div>
        <div><strong>{{ 'settlement.detail.amount' | translate }}:</strong> {{ data.batch.amount | number }} {{ 'common.rial' | translate }}</div>
        <div><strong>{{ 'settlement.detail.txCount' | translate }}:</strong> {{ data.batch.transactionCount }}</div>
        <div><strong>{{ 'settlement.detail.status' | translate }}:</strong> {{ 'settlement.status.' + data.batch.status | translate }}</div>
        @if (data.batch.referenceNumber) {
          <div><strong>{{ 'settlement.detail.ref' | translate }}:</strong> {{ data.batch.referenceNumber }}</div>
        }
        @if (data.batch.failureReason) {
          <div><strong>{{ 'settlement.detail.failureReason' | translate }}:</strong> {{ data.batch.failureReason }}</div>
        }
        <div><strong>{{ 'settlement.detail.createdAt' | translate }}:</strong> {{ data.batch.createdAt | date:'jy/jm/jd HH:mm:ss' }}</div>
        @if (data.batch.processingStartedAt) {
          <div><strong>{{ 'settlement.detail.processingAt' | translate }}:</strong> {{ data.batch.processingStartedAt | date:'jy/jm/jd HH:mm:ss' }}</div>
        }
        @if (data.batch.settledAt) {
          <div><strong>{{ 'settlement.detail.settledAt' | translate }}:</strong> {{ data.batch.settledAt | date:'jy/jm/jd HH:mm:ss' }}</div>
        }
      </div>
    </mat-dialog-content>
    <mat-dialog-actions align="end">
      <button mat-stroked-button mat-dialog-close>{{ 'common.close' | translate }}</button>
    </mat-dialog-actions>
  `,
})
export class DetailDrawer {
  data: DetailDrawerData = inject(MAT_DIALOG_DATA);
}
