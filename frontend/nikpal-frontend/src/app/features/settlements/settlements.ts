import { Component, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { MatTableModule } from '@angular/material/table';
import { MatPaginatorModule, PageEvent } from '@angular/material/paginator';
import { MatPaginatorIntl } from '@angular/material/paginator';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatCardModule } from '@angular/material/card';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { MatTooltipModule } from '@angular/material/tooltip';
import { MatDialog, MatDialogModule } from '@angular/material/dialog';
import { MatSnackBar, MatSnackBarModule } from '@angular/material/snack-bar';
import { TranslatePipe, TranslateService } from '@ngx-translate/core';

import { SettlementService, SettlementBatch, SettlementSummary } from './settlement.service';
import { PaymentService } from '../payment/payment.service';
import { ConfirmDialog } from './confirm-dialog';
import { FailDialog } from './fail-dialog';
import { DetailDrawer } from './detail-drawer';
import { AppPaginatorIntl } from '../../core/i18n/paginator-intl';

@Component({
  selector: 'app-settlements',
  standalone: true,
  providers: [{ provide: MatPaginatorIntl, useClass: AppPaginatorIntl }],
  imports: [
    CommonModule, FormsModule, TranslatePipe,
    MatTableModule, MatPaginatorModule, MatButtonModule,
    MatIconModule, MatCardModule, MatProgressSpinnerModule,
    MatFormFieldModule, MatInputModule, MatSelectModule,
    MatTooltipModule, MatDialogModule, MatSnackBarModule,
  ],
  styles: [`
    :host { display: block; direction: rtl; padding: 24px; }
    .page-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 24px; flex-wrap: wrap; gap: 12px; }
    .page-header__left { display: flex; align-items: center; gap: 12px; }
    .page-header h1 { font-size: 1.5rem; font-weight: 700; color: #0f172a; margin: 0; }
    .page-header mat-icon { color: #00a86b; font-size: 32px; width: 32px; height: 32px; }
    .filters-bar { display: flex; gap: 12px; margin-bottom: 20px; flex-wrap: wrap; align-items: center; }
    .filters-bar mat-form-field { min-width: 160px; }
    .filters-bar .range-field { max-width: 160px; }
    .summary-bar { display: flex; gap: 20px; margin-bottom: 16px; padding: 16px; background: #f8fafc; border-radius: 12px; border: 1px solid #e8ecf1; flex-wrap: wrap; }
    .summary-item { display: flex; flex-direction: column; gap: 4px; min-width: 140px; }
    .summary-item small { font-size: 0.7rem; color: #94a3b8; text-transform: uppercase; }
    .summary-item span { font-size: 1.1rem; font-weight: 700; color: #0f172a; }
    .summary-item span.prepared { color: #ea580c; }
    .summary-item span.settled { color: #16a34a; }
    .summary-item span.pending-amt { color: #2563eb; }
    .table-card { border-radius: 16px; overflow: hidden; }
    table { width: 100%; direction: rtl; }
    th { background: #f8fafc; font-weight: 600; color: #475569; padding: 12px 16px; text-align: right; }
    td { padding: 12px 16px; color: #1e293b; }
    .status-chip { font-size: 0.75rem; font-weight: 600; padding: 4px 12px; border-radius: 20px; white-space: nowrap; }
    .status-PREPARED { background: #fff3e0; color: #e65100; }
    .status-PROCESSING { background: #e3f2fd; color: #1565c0; }
    .status-SETTLED { background: #e8f5e9; color: #2e7d32; }
    .status-FAILED { background: #ffebee; color: #c62828; }
    .status-CANCELLED { background: #f3e5f5; color: #6a1b9a; }
    .amount-cell { font-weight: 600; font-family: monospace; }
    .actions-cell { white-space: nowrap; }
    .actions-cell button { min-width: 0; padding: 0 8px; }
    .empty-state { text-align: center; padding: 48px; color: #64748b; }
    .empty-state mat-icon { font-size: 48px; width: 48px; height: 48px; color: #cbd5e1; }
    .empty-state p { margin-top: 16px; }
    .loading { display: flex; justify-content: center; padding: 48px; }
  `],
  template: `
    <div class="page-header">
      <div class="page-header__left">
        <mat-icon>account_balance</mat-icon>
        <h1>{{ 'settlement.page.title' | translate }}</h1>
      </div>
      <button mat-flat-button color="primary" (click)="runNow()" [disabled]="running()">
        @if (running()) {
          <mat-spinner diameter="20"></mat-spinner>
        } @else {
          <mat-icon>play_arrow</mat-icon>
        }
        {{ 'settlement.page.runNow' | translate }}
      </button>
    </div>

    <!-- Summary -->
    @if (!loading()) {
      <div class="summary-bar">
        <div class="summary-item">
          <small>{{ 'settlement.page.prepared' | translate }}</small>
          <span class="prepared">{{ summary().prepared | number }}</span>
        </div>
        <div class="summary-item">
          <small>{{ 'settlement.page.processing' | translate }}</small>
          <span>{{ summary().processing | number }}</span>
        </div>
        <div class="summary-item">
          <small>{{ 'settlement.page.settledToday' | translate }}</small>
          <span class="settled">{{ summary().settledToday | number }}</span>
        </div>
        <div class="summary-item">
          <small>{{ 'settlement.page.pendingAmount' | translate }}</small>
          <span class="pending-amt">{{ summary().pendingAmount | number }} {{ 'common.rial' | translate }}</span>
        </div>
      </div>
    }

    <!-- Filters -->
    <div class="filters-bar">
      <mat-form-field appearance="outline">
        <mat-label>{{ 'settlement.page.merchantFilter' | translate }}</mat-label>
        <mat-select [(ngModel)]="filterMerchant" multiple (selectionChange)="applyFilters()">
          @for (m of merchants(); track m.merchantId) {
            <mat-option [value]="m.merchantId">{{ m.businessName }}</mat-option>
          }
        </mat-select>
      </mat-form-field>

      <mat-form-field appearance="outline">
        <mat-label>{{ 'settlement.page.statusFilter' | translate }}</mat-label>
        <mat-select [(ngModel)]="filterStatus" (selectionChange)="applyFilters()">
          <mat-option value="">{{ 'settlement.page.allStatuses' | translate }}</mat-option>
          <mat-option value="PREPARED">{{ 'settlement.status.PREPARED' | translate }}</mat-option>
          <mat-option value="PROCESSING">{{ 'settlement.status.PROCESSING' | translate }}</mat-option>
          <mat-option value="SETTLED">{{ 'settlement.status.SETTLED' | translate }}</mat-option>
          <mat-option value="FAILED">{{ 'settlement.status.FAILED' | translate }}</mat-option>
          <mat-option value="CANCELLED">{{ 'settlement.status.CANCELLED' | translate }}</mat-option>
        </mat-select>
      </mat-form-field>

      <mat-form-field appearance="outline" class="range-field">
        <mat-label>{{ 'settlement.page.dateFrom' | translate }}</mat-label>
        <input matInput type="date" [(ngModel)]="filterDateFrom" (change)="applyFilters()" />
      </mat-form-field>

      <mat-form-field appearance="outline" class="range-field">
        <mat-label>{{ 'settlement.page.dateTo' | translate }}</mat-label>
        <input matInput type="date" [(ngModel)]="filterDateTo" (change)="applyFilters()" />
      </mat-form-field>

      <button mat-stroked-button (click)="resetFilters()">
        <mat-icon>refresh</mat-icon> {{ 'common.reset' | translate }}
      </button>
    </div>

    @if (loading()) {
      <div class="loading">
        <mat-spinner diameter="40"></mat-spinner>
      </div>
    } @else if (batches().length === 0) {
      <mat-card class="empty-state">
        <mat-icon>account_balance</mat-icon>
        <p>{{ 'settlement.page.empty' | translate }}</p>
      </mat-card>
    } @else {
      <mat-card class="table-card">
        <table mat-table [dataSource]="batches()">
          <ng-container matColumnDef="merchantId">
            <th mat-header-cell *matHeaderCellDef>{{ 'settlement.page.colMerchant' | translate }}</th>
            <td mat-cell *matCellDef="let b">{{ getMerchantName(b.merchantId) }}</td>
          </ng-container>
          <ng-container matColumnDef="businessDate">
            <th mat-header-cell *matHeaderCellDef>{{ 'settlement.page.colDate' | translate }}</th>
            <td mat-cell *matCellDef="let b">{{ b.businessDate }}</td>
          </ng-container>
          <ng-container matColumnDef="amount">
            <th mat-header-cell *matHeaderCellDef>{{ 'settlement.page.colAmount' | translate }}</th>
            <td mat-cell *matCellDef="let b" class="amount-cell">{{ b.amount | number }} {{ 'common.rial' | translate }}</td>
          </ng-container>
          <ng-container matColumnDef="transactionCount">
            <th mat-header-cell *matHeaderCellDef>{{ 'settlement.page.colTxCount' | translate }}</th>
            <td mat-cell *matCellDef="let b">{{ b.transactionCount }}</td>
          </ng-container>
          <ng-container matColumnDef="status">
            <th mat-header-cell *matHeaderCellDef>{{ 'settlement.page.colStatus' | translate }}</th>
            <td mat-cell *matCellDef="let b">
              <span class="status-chip" [ngClass]="'status-' + b.status">{{ 'settlement.status.' + b.status | translate }}</span>
            </td>
          </ng-container>
          <ng-container matColumnDef="createdAt">
            <th mat-header-cell *matHeaderCellDef>{{ 'settlement.page.colCreatedAt' | translate }}</th>
            <td mat-cell *matCellDef="let b">{{ b.createdAt | date:'jy/jm/jd HH:mm' }}</td>
          </ng-container>
          <ng-container matColumnDef="settledAt">
            <th mat-header-cell *matHeaderCellDef>{{ 'settlement.page.colSettledAt' | translate }}</th>
            <td mat-cell *matCellDef="let b">{{ b.settledAt ? (b.settledAt | date:'jy/jm/jd HH:mm') : '-' }}</td>
          </ng-container>
          <ng-container matColumnDef="referenceNumber">
            <th mat-header-cell *matHeaderCellDef>{{ 'settlement.page.colRef' | translate }}</th>
            <td mat-cell *matCellDef="let b">{{ b.referenceNumber || '-' }}</td>
          </ng-container>
          <ng-container matColumnDef="actions">
            <th mat-header-cell *matHeaderCellDef></th>
            <td mat-cell *matCellDef="let b" class="actions-cell">
              @if (b.status === 'PREPARED' || b.status === 'PROCESSING') {
                <button mat-flat-button color="primary" (click)="confirmSettlement(b)">
                  <mat-icon>check_circle</mat-icon> {{ 'settlement.page.confirmBtn' | translate }}
                </button>
                <button mat-stroked-button color="warn" style="margin-inline-start:4px" (click)="markFailed(b)">
                  <mat-icon>cancel</mat-icon>
                </button>
              }
              <button mat-icon-button (click)="viewDetails(b)">
                <mat-icon>visibility</mat-icon>
              </button>
            </td>
          </ng-container>
          <tr mat-header-row *matHeaderRowDef="displayedColumns"></tr>
          <tr mat-row *matRowDef="let row; columns: displayedColumns;"></tr>
        </table>
        <mat-paginator [length]="total()" [pageSize]="pageSize()" [pageSizeOptions]="[10, 20, 50]" (page)="onPageChange($event)" showFirstLastButtons dir="rtl" />
      </mat-card>
    }
  `,
})
export class Settlements implements OnInit {
  private readonly settlementService = inject(SettlementService);
  private readonly paymentService = inject(PaymentService);
  private readonly dialog = inject(MatDialog);
  private readonly snack = inject(MatSnackBar);
  private readonly translate = inject(TranslateService);

  displayedColumns = ['merchantId', 'businessDate', 'amount', 'transactionCount', 'status', 'createdAt', 'settledAt', 'referenceNumber', 'actions'];
  batches = signal<SettlementBatch[]>([]);
  total = signal(0);
  page = signal(1);
  pageSize = signal(20);
  loading = signal(true);
  running = signal(false);
  summary = signal<SettlementSummary>({ prepared: 0, processing: 0, settledToday: 0, pendingAmount: 0 });
  merchants = signal<{ merchantId: string; businessName: string }[]>([]);

  filterMerchant: string[] = [];
  filterStatus = '';
  filterDateFrom = '';
  filterDateTo = '';

  ngOnInit(): void {
    this.loadMerchants();
    this.loadSummary();
    this.loadBatches();
  }

  loadMerchants(): void {
    this.paymentService.listMerchants().subscribe({
      next: (res) => this.merchants.set(res.data),
      error: () => {},
    });
  }

  loadSummary(): void {
    this.settlementService.summary().subscribe({
      next: (res) => this.summary.set(res.data),
      error: () => {},
    });
  }

  loadBatches(): void {
    this.loading.set(true);
    this.settlementService.list({
      page: this.page(),
      pageSize: this.pageSize(),
      merchantId: this.filterMerchant.length > 0 ? this.filterMerchant.join(',') : undefined,
      status: this.filterStatus || undefined,
      dateFrom: this.filterDateFrom || undefined,
      dateTo: this.filterDateTo || undefined,
    }).subscribe({
      next: (res) => {
        this.batches.set(res.data.items);
        this.total.set(res.data.total);
        this.loading.set(false);
      },
      error: () => this.loading.set(false),
    });
  }

  getMerchantName(id: string): string {
    return this.merchants().find(m => m.merchantId === id)?.businessName ?? id;
  }

  applyFilters(): void { this.page.set(1); this.loadBatches(); this.loadSummary(); }

  resetFilters(): void {
    this.filterMerchant = [];
    this.filterStatus = '';
    this.filterDateFrom = '';
    this.filterDateTo = '';
    this.page.set(1);
    this.loadBatches();
  }

  onPageChange(event: PageEvent): void {
    this.page.set(event.pageIndex + 1);
    this.pageSize.set(event.pageSize);
    this.loadBatches();
  }

  runNow(): void {
    this.running.set(true);
    this.settlementService.runNow().subscribe({
      next: (res) => {
        this.running.set(false);
        const data = res.data;
        if (data.skipped) {
          this.snack.open(this.translate.instant('settlement.page.alreadyPrepared'), '', { duration: 3000, direction: 'rtl' });
        } else {
          this.snack.open(this.translate.instant('settlement.page.runSuccess', { count: data.batches.length }), '', { duration: 5000, direction: 'rtl' });
        }
        this.loadBatches();
        this.loadSummary();
      },
      error: (err) => {
        this.running.set(false);
        this.snack.open(err?.error?.message || this.translate.instant('settlement.page.runError'), '', { duration: 5000, direction: 'rtl' });
      },
    });
  }

  confirmSettlement(batch: SettlementBatch): void {
    const dialogRef = this.dialog.open(ConfirmDialog, {
      data: { batch, merchantName: this.getMerchantName(batch.merchantId) },
      width: '480px', direction: 'rtl',
    });
    dialogRef.afterClosed().subscribe((result) => {
      if (result?.confirmed) {
        this.settlementService.confirm(batch._id, result.referenceNumber, result.actualSettledAmount).subscribe({
          next: () => {
            this.snack.open(this.translate.instant('settlement.page.confirmSuccess'), '', { duration: 3000, direction: 'rtl' });
            this.loadBatches(); this.loadSummary();
          },
          error: (err) => this.snack.open(err?.error?.message || '', '', { duration: 5000, direction: 'rtl' }),
        });
      }
    });
  }

  markFailed(batch: SettlementBatch): void {
    const dialogRef = this.dialog.open(FailDialog, {
      data: { batch, merchantName: this.getMerchantName(batch.merchantId) },
      width: '400px', direction: 'rtl',
    });
    dialogRef.afterClosed().subscribe((result) => {
      if (result?.confirmed) {
        this.settlementService.fail(batch._id, result.reason).subscribe({
          next: () => {
            this.snack.open(this.translate.instant('settlement.page.failSuccess'), '', { duration: 3000, direction: 'rtl' });
            this.loadBatches(); this.loadSummary();
          },
          error: (err) => this.snack.open(err?.error?.message || '', '', { duration: 5000, direction: 'rtl' }),
        });
      }
    });
  }

  viewDetails(batch: SettlementBatch): void {
    this.dialog.open(DetailDrawer, {
      data: { batch, merchantName: this.getMerchantName(batch.merchantId) },
      width: '600px', direction: 'rtl',
    });
  }
}
