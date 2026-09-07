import { Component, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { MatDialogModule, MatDialogRef, MAT_DIALOG_DATA } from '@angular/material/dialog';
import { MatButtonModule } from '@angular/material/button';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatIconModule } from '@angular/material/icon';
import { TranslatePipe } from '@ngx-translate/core';
import { SettlementBatch } from './settlement.service';

export interface ConfirmDialogData {
  batch: SettlementBatch;
  merchantName: string;
}

@Component({
  selector: 'app-confirm-dialog',
  standalone: true,
  imports: [CommonModule, FormsModule, MatDialogModule, MatButtonModule, MatFormFieldModule, MatInputModule, MatIconModule, TranslatePipe],
  template: `
    <h2 mat-dialog-title>{{ 'settlement.confirm.title' | translate }}</h2>
    <mat-dialog-content>
      <div style="display:flex;flex-direction:column;gap:12px;padding:8px 0">
        <div><strong>{{ 'settlement.confirm.merchant' | translate }}:</strong> {{ data.merchantName }}</div>
        <div><strong>{{ 'settlement.confirm.amount' | translate }}:</strong> {{ data.batch.amount | number }} {{ 'common.rial' | translate }}</div>
        <div><strong>{{ 'settlement.confirm.txCount' | translate }}:</strong> {{ data.batch.transactionCount }}</div>
        <div><strong>{{ 'settlement.confirm.date' | translate }}:</strong> {{ data.batch.businessDate }}</div>
        <mat-form-field appearance="outline" style="margin-top:8px">
          <mat-label>{{ 'settlement.confirm.actualAmount' | translate }}</mat-label>
          <input matInput type="number" [(ngModel)]="actualSettledAmount" min="0" required />
          <mat-icon matSuffix>payments</mat-icon>
        </mat-form-field>
        <mat-form-field appearance="outline" style="margin-top:8px">
          <mat-label>{{ 'settlement.confirm.refLabel' | translate }}</mat-label>
          <input matInput [(ngModel)]="referenceNumber" placeholder="{{ 'settlement.confirm.refPlaceholder' | translate }}" />
          <mat-icon matSuffix>confirmation_number</mat-icon>
        </mat-form-field>
        <p style="color:#64748b;font-size:0.85rem">{{ 'settlement.confirm.question' | translate }}</p>
      </div>
    </mat-dialog-content>
    <mat-dialog-actions align="end">
      <button mat-stroked-button mat-dialog-close>{{ 'settlement.confirm.cancel' | translate }}</button>
      <button mat-flat-button color="primary" (click)="confirm()" [disabled]="actualSettledAmount === null || actualSettledAmount < 0">{{ 'settlement.confirm.confirmBtn' | translate }}</button>
    </mat-dialog-actions>
  `,
})
export class ConfirmDialog {
  dialogRef = inject(MatDialogRef<ConfirmDialog>);
  data: ConfirmDialogData = inject(MAT_DIALOG_DATA);
  referenceNumber = '';
  actualSettledAmount: number | null = null;

  confirm(): void {
    this.dialogRef.close({ confirmed: true, referenceNumber: this.referenceNumber || undefined, actualSettledAmount: this.actualSettledAmount ?? this.data.batch.amount });
  }
}
