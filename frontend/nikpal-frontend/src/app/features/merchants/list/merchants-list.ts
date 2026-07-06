import { Component, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { MatTableModule } from '@angular/material/table';
import { MatPaginatorModule, PageEvent } from '@angular/material/paginator';
import { MatIconModule } from '@angular/material/icon';
import { MatButtonModule } from '@angular/material/button';
import { MatChipsModule } from '@angular/material/chips';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { TranslatePipe } from '@ngx-translate/core';
import { MatSnackBar, MatSnackBarModule } from '@angular/material/snack-bar';
import { BreadcrumbService } from '../../../core/services/breadcrumbs.service';
import { MerchantApiService, MerchantDto } from '../merchant-api.service';

interface MerchantListItem {
  _id: string;
  code: string;
  businessName: string;
  status: string;
  riskLevel: string;
  tags: string[];
  createdAt: string;
}

interface PagedResult<T> { items: T[]; total: number; page: number; pageSize: number; }

@Component({
  selector: 'app-merchants-list',
  standalone: true,
  imports: [CommonModule, MatTableModule, MatPaginatorModule, MatIconModule, MatButtonModule, MatChipsModule, MatFormFieldModule, MatInputModule, MatSelectModule, MatProgressSpinnerModule, MatSnackBarModule, FormsModule, RouterLink, TranslatePipe],
  template: `
  <section class="container">
    <header class="page-header">
      <h1>{{ 'pages.merchants.title' | translate }}</h1>
      <a mat-flat-button color="primary" [routerLink]="['/merchants/new']"><mat-icon>add</mat-icon> {{ 'pages.merchants.create' | translate }}</a>
    </header>

    <div class="filters">
      <mat-form-field appearance="outline">
        <mat-icon matPrefix>search</mat-icon>
        <input matInput [(ngModel)]="q" (ngModelChange)="reload()" placeholder="{{ 'common.search' | translate }}">
      </mat-form-field>
      <mat-form-field appearance="outline">
        <mat-label>{{ 'merchant.status' | translate }}</mat-label>
        <mat-select [(ngModel)]="status" (selectionChange)="reload()">
          <mat-option [value]="''">{{ 'common.all' | translate }}</mat-option>
          <mat-option value="pending">{{ 'merchant.status_pending' | translate }}</mat-option>
          <mat-option value="kyc_pending">{{ 'merchant.status_kyc_pending' | translate }}</mat-option>
          <mat-option value="active">{{ 'merchant.status_active' | translate }}</mat-option>
          <mat-option value="suspended">{{ 'merchant.status_suspended' | translate }}</mat-option>
          <mat-option value="rejected">{{ 'merchant.status_rejected' | translate }}</mat-option>
          <mat-option value="archived">{{ 'merchant.status_archived' | translate }}</mat-option>
        </mat-select>
      </mat-form-field>

      <mat-form-field appearance="outline">
        <mat-label>{{ 'merchant.riskLevel' | translate }}</mat-label>
        <mat-select [(ngModel)]="riskLevel" (selectionChange)="reload()">
          <mat-option [value]="''">{{ 'common.all' | translate }}</mat-option>
          <mat-option value="low">{{ 'merchant.risk_low' | translate }}</mat-option>
          <mat-option value="medium">{{ 'merchant.risk_medium' | translate }}</mat-option>
          <mat-option value="high">{{ 'merchant.risk_high' | translate }}</mat-option>
          <mat-option value="critical">{{ 'merchant.risk_critical' | translate }}</mat-option>
        </mat-select>
      </mat-form-field>

      <mat-form-field appearance="outline">
        <mat-label>{{ 'common.from' | translate }}</mat-label>
        <input matInput type="date" [(ngModel)]="from" (change)="reload()" />
      </mat-form-field>

      <mat-form-field appearance="outline">
        <mat-label>{{ 'common.to' | translate }}</mat-label>
        <input matInput type="date" [(ngModel)]="to" (change)="reload()" />
      </mat-form-field>
    </div>

    <div class="loading" *ngIf="loading">
      <mat-progress-spinner mode="indeterminate" diameter="28"></mat-progress-spinner>
      <span>{{ 'common.loading' | translate }}</span>
    </div>

    <table mat-table [dataSource]="data.items" class="mat-elevation-z1" *ngIf="!loading">
      <ng-container matColumnDef="code">
        <th mat-header-cell *matHeaderCellDef>{{ 'merchant.code' | translate }}</th>
        <td mat-cell *matCellDef="let m"><a [routerLink]="['/merchants', m._id]">{{ m.code }}</a></td>
      </ng-container>

      <ng-container matColumnDef="businessName">
        <th mat-header-cell *matHeaderCellDef>{{ 'merchant.businessName' | translate }}</th>
        <td mat-cell *matCellDef="let m">{{ m.businessName }}</td>
      </ng-container>

      <ng-container matColumnDef="status">
        <th mat-header-cell *matHeaderCellDef>{{ 'merchant.status' | translate }}</th>
        <td mat-cell *matCellDef="let m"><mat-chip selected>{{ m.status }}</mat-chip></td>
      </ng-container>

      <ng-container matColumnDef="riskLevel">
        <th mat-header-cell *matHeaderCellDef>{{ 'merchant.riskLevel' | translate }}</th>
        <td mat-cell *matCellDef="let m">{{ m.riskLevel }}</td>
      </ng-container>

      <ng-container matColumnDef="createdAt">
        <th mat-header-cell *matHeaderCellDef>{{ 'common.createdAt' | translate }}</th>
        <td mat-cell *matCellDef="let m">{{ m.createdAt | date:'medium' }}</td>
      </ng-container>

      <tr mat-header-row *matHeaderRowDef="displayedColumns"></tr>
      <tr mat-row *matRowDef="let row; columns: displayedColumns;"></tr>
    </table>

    <mat-paginator [length]="data.total" [pageSize]="data.pageSize" [pageIndex]="data.page - 1" (page)="onPage($event)"></mat-paginator>
  </section>
  `,
  styles: [`.container{padding:16px}.page-header{display:flex;align-items:center;gap:12px;justify-content:space-between}.filters{display:flex;flex-wrap:wrap;gap:12px;margin:12px 0}.loading{display:flex;align-items:center;gap:8px;margin:16px 0}`]
})
export class MerchantsList {
  private api = inject(MerchantApiService);
  private snack = inject(MatSnackBar);
  private breadcrumbs = inject(BreadcrumbService);
  data: PagedResult<MerchantListItem> = { items: [], total: 0, page: 1, pageSize: 20 };
  displayedColumns = ['code','businessName','status','riskLevel','createdAt'];
  q = '';
  status = '';
  riskLevel = '';
  from = '';
  to = '';
  loading = false;

  ngOnInit(){ this.reload(); }

  reload(){
    this.breadcrumbs.set([{ label: 'خانه', url: '/' }, { label: 'پذیرندگان' }]);
    const params: any = { page: this.data.page, pageSize: this.data.pageSize };
    if (this.q) params.q = this.q;
    if (this.status) params.status = this.status;
    if (this.riskLevel) params.riskLevel = this.riskLevel;
    if (this.from) params.from = this.from;
    if (this.to) params.to = this.to;
    this.loading = true;
    this.api.list(params).subscribe({
      next: (r) => { this.data = r.data; this.loading = false; },
      error: () => { this.loading = false; this.snack.open('خطا در دریافت اطلاعات', undefined, { duration: 3000 }); }
    });
  }

  onPage(e: PageEvent){
    this.data.page = (e.pageIndex ?? 0) + 1;
    this.data.pageSize = e.pageSize ?? 20;
    this.reload();
  }
}
