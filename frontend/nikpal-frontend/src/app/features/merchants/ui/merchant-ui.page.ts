import { CommonModule } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatMenuModule } from '@angular/material/menu';
import { MatPaginatorModule, PageEvent } from '@angular/material/paginator';
import { MatChipsModule } from '@angular/material/chips';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { MatDialog, MatDialogModule } from '@angular/material/dialog';
import { MatTooltipModule } from '@angular/material/tooltip';
import { MatSnackBar, MatSnackBarModule } from '@angular/material/snack-bar';
import { FormsModule } from '@angular/forms';

import { PageHeader } from '../../../shared/components/page-header/page-header';
import { StatCard } from '../../../shared/components/stat-card/stat-card';
import { EmptyState } from '../../../shared/components/empty-state/empty-state';
import { StatusBadge } from '../../../shared/components/status-badge/status-badge';
import { Skeleton } from '../../../shared/components/skeleton/skeleton';
import { MerchantCreateDialog } from './dialogs/merchant-create.dialog';
import { MerchantApiService, MerchantDto } from '../merchant-api.service';

interface MerchantVM {
  id: string;
  code: string;
  businessName: string;
  legalName: string;
  ownerFullName: string;
  contactPerson: string;
  mobile: string;
  email: string;
  status: 'active' | 'pending' | 'kyc_pending' | 'suspended' | 'rejected' | 'archived';
  risk: 'low' | 'medium' | 'high' | 'critical';
  gateways: number;
  createdAt: string;
  tags: string[];
}

function statusToBadge(status: MerchantVM['status']): { label: string; variant: 'success' | 'warning' | 'neutral' } {
  switch (status) {
    case 'active': return { label: 'فعال', variant: 'success' };
    case 'kyc_pending': return { label: 'در انتظار احراز', variant: 'warning' };
    case 'pending': return { label: 'در انتظار تایید', variant: 'warning' };
    case 'suspended': return { label: 'تعلیق', variant: 'warning' };
    case 'rejected': return { label: 'رد شده', variant: 'neutral' };
    case 'archived': return { label: 'بایگانی', variant: 'neutral' };
  }
}

function riskLabel(risk: MerchantVM['risk']): string {
  switch (risk) {
    case 'low': return 'کم';
    case 'medium': return 'متوسط';
    case 'high': return 'زیاد';
    case 'critical': return 'بحرانی';
  }
}

function riskColor(risk: MerchantVM['risk']): string {
  switch (risk) {
    case 'low': return '#16a34a';
    case 'medium': return '#d97706';
    case 'high': return '#dc2626';
    case 'critical': return '#7c3aed';
  }
}

@Component({
  selector: 'app-merchant-ui',
  standalone: true,
  imports: [
    CommonModule, FormsModule, RouterLink,
    MatButtonModule, MatIconModule, MatMenuModule, MatPaginatorModule,
    MatChipsModule, MatFormFieldModule, MatInputModule, MatSelectModule,
    MatDialogModule, MatTooltipModule, MatSnackBarModule,
    PageHeader, StatCard, EmptyState, StatusBadge, Skeleton,
  ],
  template: `
  <section class="merchants-page">
    <!-- Page Header -->
    <app-page-header
      [title]="'پذیرندگان'"
      [subtitle]="'مدیریت و مشاهده تمام پذیرندگان سامانه'"
      [primaryButton]="{ label: 'پذیرنده جدید', icon: 'add', action: onCreate }"
      [secondaryActions]="[
        { label: 'بازنشانی', icon: 'refresh', action: onRefresh }
      ]"
    />

    <!-- Stats Row -->
    <div class="stats-row">
      <app-stat-card icon="storefront" [value]="totalCount().toLocaleString('fa-IR')" label="کل پذیرندگان" />
      <app-stat-card icon="check_circle" [value]="activeCount().toLocaleString('fa-IR')" label="فعال" />
      <app-stat-card icon="pending" [value]="pendingCount().toLocaleString('fa-IR')" label="در انتظار تایید" />
      <app-stat-card icon="block" [value]="suspendedCount().toLocaleString('fa-IR')" label="تعلیق شده" />
    </div>

    <!-- Search & Filter Bar -->
    <div class="toolbar">
      <mat-form-field appearance="outline" class="search-field">
        <mat-icon matPrefix>search</mat-icon>
        <input matInput [(ngModel)]="filters.q" (keyup.enter)="applyFilters()" placeholder="جستجو در نام، کد یا مسئول...">
      </mat-form-field>

      <mat-form-field appearance="outline" class="filter-field">
        <mat-label>وضعیت</mat-label>
        <mat-select [(ngModel)]="filters.status" (selectionChange)="applyFilters()">
          <mat-option value="">همه وضعیت‌ها</mat-option>
          <mat-option value="active">فعال</mat-option>
          <mat-option value="pending">در انتظار تایید</mat-option>
          <mat-option value="kyc_pending">در انتظار احراز هویت</mat-option>
          <mat-option value="suspended">تعلیق شده</mat-option>
          <mat-option value="rejected">رد شده</mat-option>
          <mat-option value="archived">بایگانی شده</mat-option>
        </mat-select>
      </mat-form-field>

      <mat-form-field appearance="outline" class="filter-field">
        <mat-label>سطح ریسک</mat-label>
        <mat-select [(ngModel)]="filters.risk" (selectionChange)="applyFilters()">
          <mat-option value="">همه</mat-option>
          <mat-option value="low">کم</mat-option>
          <mat-option value="medium">متوسط</mat-option>
          <mat-option value="high">زیاد</mat-option>
          <mat-option value="critical">بحرانی</mat-option>
        </mat-select>
      </mat-form-field>

      <div class="toolbar-spacer"></div>

      <span class="result-count" *ngIf="!loading">
        {{ filtered().length | number:'1.0-0':'fa-IR' }} از {{ total() | number:'1.0-0':'fa-IR' }} پذیرنده
      </span>
    </div>

    <!-- Loading State -->
    <ng-container *ngIf="loading">
      <div class="stats-row">
        <app-skeleton height="104px"></app-skeleton>
        <app-skeleton height="104px"></app-skeleton>
        <app-skeleton height="104px"></app-skeleton>
        <app-skeleton height="104px"></app-skeleton>
      </div>
      <div class="cards-grid">
        <app-skeleton height="220px"></app-skeleton>
        <app-skeleton height="220px"></app-skeleton>
        <app-skeleton height="220px"></app-skeleton>
        <app-skeleton height="220px"></app-skeleton>
        <app-skeleton height="220px"></app-skeleton>
        <app-skeleton height="220px"></app-skeleton>
      </div>
    </ng-container>

    <!-- Empty State -->
    <ng-container *ngIf="!loading && filtered().length === 0">
      <app-empty-state
        [title]="filters.q || filters.status || filters.risk ? 'هیچ پذیرنده‌ای با این فیلترها یافت نشد.' : 'هنوز هیچ پذیرنده‌ای ثبت نشده است.'"
        [description]="filters.q || filters.status || filters.risk ? 'لطفا فیلترهای دیگری را امتحان کنید.' : 'برای شروع، اولین پذیرنده را ایجاد کنید.'"
      ></app-empty-state>
    </ng-container>

    <!-- Merchant Cards Grid -->
    <div class="cards-grid" *ngIf="!loading && filtered().length > 0">
      <article
        class="merchant-card"
        *ngFor="let m of pagedItems()"
        [routerLink]="['/merchants', m.id]"
      >
        <!-- Card Header -->
        <header class="card-header">
          <div class="card-avatar" [style.background]="avatarColor(m.businessName)">
            {{ m.businessName.charAt(0) }}
          </div>
          <div class="card-title-group">
            <h3 class="card-title">{{ m.businessName }}</h3>
            <span class="card-code">{{ m.code }}</span>
          </div>
          <div class="card-badges">
            <app-status-badge
              [label]="statusToBadge(m.status).label"
              [variant]="statusToBadge(m.status).variant"
            />
          </div>
        </header>

        <!-- Card Body -->
        <div class="card-body">
          <div class="card-info-row">
            <div class="card-info-item">
              <mat-icon class="info-icon">person</mat-icon>
              <div>
                <span class="info-label">نام مسئول</span>
                <span class="info-value">{{ m.contactPerson }}</span>
              </div>
            </div>
            <div class="card-info-item">
              <mat-icon class="info-icon">call</mat-icon>
              <div>
                <span class="info-label">شماره تماس</span>
                <span class="info-value" dir="ltr">{{ m.mobile }}</span>
              </div>
            </div>
          </div>

          <div class="card-info-row">
            <div class="card-info-item">
              <mat-icon class="info-icon">mail</mat-icon>
              <div>
                <span class="info-label">ایمیل</span>
                <span class="info-value" dir="ltr">{{ m.email }}</span>
              </div>
            </div>
            <div class="card-info-item">
              <mat-icon class="info-icon">shield</mat-icon>
              <div>
                <span class="info-label">سطح ریسک</span>
                <span class="info-value" [style.color]="riskColor(m.risk)">{{ riskLabel(m.risk) }}</span>
              </div>
            </div>
          </div>

          <!-- Tags -->
          <div class="card-tags" *ngIf="m.tags.length > 0">
            <span class="tag-chip" *ngFor="let tag of m.tags.slice(0, 3)">{{ tag }}</span>
            <span class="more-tags" *ngIf="m.tags.length > 3">+{{ m.tags.length - 3 }}</span>
          </div>
        </div>

        <!-- Card Footer -->
        <footer class="card-footer">
          <span class="footer-date">
            <mat-icon class="footer-icon">calendar_today</mat-icon>
            {{ m.createdAt }}
          </span>
          <div class="footer-actions" (click)="$event.stopPropagation()">
            <button
              mat-icon-button
              matTooltip="ویرایش"
              [routerLink]="['/merchants', m.id, 'edit']"
            >
              <mat-icon>edit</mat-icon>
            </button>
            <button
              mat-icon-button
              [matMenuTriggerFor]="cardMenu"
              matTooltip="عملیات بیشتر"
            >
              <mat-icon>more_vert</mat-icon>
            </button>
            <mat-menu #cardMenu="matMenu">
              <button mat-menu-item (click)="changeStatus(m, m.status === 'active' ? 'suspended' : 'active')">
                <mat-icon>{{ m.status === 'active' ? 'block' : 'check_circle' }}</mat-icon>
                <span>{{ m.status === 'active' ? 'تعلیق' : 'فعال‌سازی' }}</span>
              </button>
              <button mat-menu-item [routerLink]="['/merchants', m.id]">
                <mat-icon>visibility</mat-icon>
                <span>مشاهده جزییات</span>
              </button>
              <button mat-menu-item (click)="remove(m)">
                <mat-icon color="warn">delete</mat-icon>
                <span>حذف</span>
              </button>
            </mat-menu>
          </div>
        </footer>
      </article>
    </div>

    <!-- Pagination -->
    <mat-paginator
      *ngIf="!loading && filtered().length > 0"
      [length]="filtered().length"
      [pageSize]="pageSize()"
      [pageIndex]="pageIndex()"
      [pageSizeOptions]="[12, 24, 48]"
      (page)="onPage($event)"
      class="paginator"
    ></mat-paginator>
  </section>
  `,
  styles: [`
    :host {
      display: block;
      min-height: 100%;
      background: #f8fafc;
    }

    .merchants-page {
      padding: 24px;
      display: flex;
      flex-direction: column;
      gap: 20px;
      max-width: 1440px;
      margin: 0 auto;
    }

    .stats-row {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 16px;
    }

    .toolbar {
      display: flex;
      align-items: center;
      gap: 12px;
      flex-wrap: wrap;
    }

    .search-field {
      flex: 1;
      min-width: 260px;
    }

    .filter-field {
      width: 180px;
    }

    .toolbar-spacer {
      flex: 1;
    }

    .result-count {
      color: #64748b;
      font-size: 0.875rem;
      white-space: nowrap;
    }

    .cards-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(360px, 1fr));
      gap: 16px;
    }

    .merchant-card {
      background: #fff;
      border: 1px solid #e2e8f0;
      border-radius: 16px;
      padding: 20px;
      cursor: pointer;
      transition: all 0.2s ease;
      display: flex;
      flex-direction: column;
      gap: 16px;
      text-decoration: none;
      color: inherit;
    }

    .merchant-card:hover {
      border-color: #00a86b;
      box-shadow: 0 4px 24px rgba(0, 168, 107, 0.1);
      transform: translateY(-2px);
    }

    .card-header {
      display: flex;
      align-items: flex-start;
      gap: 12px;
    }

    .card-avatar {
      width: 44px;
      height: 44px;
      border-radius: 12px;
      display: flex;
      align-items: center;
      justify-content: center;
      color: #fff;
      font-weight: 700;
      font-size: 1.1rem;
      flex-shrink: 0;
    }

    .card-title-group {
      flex: 1;
      min-width: 0;
    }

    .card-title {
      margin: 0;
      font-size: 1rem;
      font-weight: 700;
      color: #0f172a;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .card-code {
      font-size: 0.8rem;
      color: #64748b;
      font-family: 'SF Mono', 'Cascadia Code', monospace;
      direction: ltr;
      display: inline-block;
    }

    .card-badges {
      flex-shrink: 0;
    }

    .card-body {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .card-info-row {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
    }

    .card-info-item {
      display: flex;
      align-items: flex-start;
      gap: 8px;
    }

    .info-icon {
      font-size: 18px;
      width: 18px;
      height: 18px;
      color: #94a3b8;
      margin-top: 1px;
      flex-shrink: 0;
    }

    .info-label {
      display: block;
      font-size: 0.7rem;
      color: #94a3b8;
      margin-bottom: 1px;
    }

    .info-value {
      display: block;
      font-size: 0.85rem;
      color: #334155;
      font-weight: 500;
    }

    .card-tags {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
    }

    .tag-chip {
      font-size: 0.7rem;
      padding: 2px 8px;
      border-radius: 999px;
      background: #f1f5f9;
      color: #475569;
      border: 1px solid #e2e8f0;
    }

    .more-tags {
      font-size: 0.7rem;
      color: #94a3b8;
    }

    .card-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding-top: 12px;
      border-top: 1px solid #f1f5f9;
    }

    .footer-date {
      display: flex;
      align-items: center;
      gap: 4px;
      font-size: 0.75rem;
      color: #94a3b8;
    }

    .footer-icon {
      font-size: 14px;
      width: 14px;
      height: 14px;
    }

    .footer-actions {
      display: flex;
      gap: 4px;
    }

    .footer-actions button {
      opacity: 0;
      transition: opacity 0.15s;
    }

    .merchant-card:hover .footer-actions button {
      opacity: 1;
    }

    .paginator {
      background: #fff;
      border: 1px solid #e2e8f0;
      border-radius: 16px;
      overflow: hidden;
    }

    @media (max-width: 900px) {
      .merchants-page {
        padding: 16px;
        gap: 14px;
      }

      .stats-row {
        grid-template-columns: repeat(2, minmax(0, 1fr));
      }

      .cards-grid {
        grid-template-columns: 1fr;
      }

      .toolbar {
        flex-direction: column;
      }

      .search-field,
      .filter-field {
        width: 100%;
      }
    }
  `]
})
export class MerchantUIPage {
  items = signal<MerchantVM[]>([]);
  total = signal(0);
  filters = { q: '', code: '', status: '', risk: '', from: '', to: '', tags: '' };
  pageIndex = signal(0);
  pageSize = signal(12);
  loading = false;

  private dialog = inject(MatDialog);
  private api = inject(MerchantApiService);
  private snack = inject(MatSnackBar);

  totalCount = computed(() => this.total());
  activeCount = computed(() => this.items().filter(m => m.status === 'active').length);
  pendingCount = computed(() => this.items().filter(m => m.status === 'pending' || m.status === 'kyc_pending').length);
  suspendedCount = computed(() => this.items().filter(m => m.status === 'suspended').length);

  onCreate = () => {
    this.dialog.open(MerchantCreateDialog, { width: '720px' }).afterClosed().subscribe((payload) => {
      if (!payload) return;
      this.api.create(payload).subscribe({
        next: () => {
          this.snack.open('پذیرنده با موفقیت ایجاد شد.', undefined, { duration: 3000 });
          this.load();
        },
        error: (err) => {
          const msg = err?.error?.message || err?.error?.errors?.[0]?.msg || err?.message || 'خطا در ایجاد پذیرنده.';
          this.snack.open(msg, undefined, { duration: 5000 });
        },
      });
    });
  };

  onExport = () => {};
  onRefresh = () => this.load();

  ngOnInit() { this.load(); }

  statusToBadge = statusToBadge;
  riskLabel = riskLabel;
  riskColor = riskColor;

  avatarColor(name: string): string {
    const colors = ['#00a86b', '#3b82f6', '#8b5cf6', '#f59e0b', '#ef4444', '#06b6d4', '#ec4899', '#84cc16'];
    let hash = 0;
    for (let i = 0; i < name.length; i++) {
      hash = name.charCodeAt(i) + ((hash << 5) - hash);
    }
    return colors[Math.abs(hash) % colors.length];
  }

  filtered() {
    const f = this.filters;
    return this.items().filter(m => {
      if (f.q) {
        const q = f.q.toLowerCase();
        if (!m.businessName.toLowerCase().includes(q) &&
          !m.code.toLowerCase().includes(q) &&
          !m.contactPerson.toLowerCase().includes(q)) return false;
      }
      if (f.code && !m.code.includes(f.code)) return false;
      if (f.status && m.status !== f.status) return false;
      if (f.risk && m.risk !== f.risk) return false;
      if (f.tags) {
        const tagList = f.tags.split(',').map(t => t.trim()).filter(Boolean);
        if (tagList.length && !tagList.some(t => m.tags.includes(t))) return false;
      }
      return true;
    });
  }

  pagedItems() {
    const start = this.pageIndex() * this.pageSize();
    return this.filtered().slice(start, start + this.pageSize());
  }

  onPage(e: PageEvent) {
    this.pageIndex.set(e.pageIndex);
    this.pageSize.set(e.pageSize);
  }

  applyFilters() {
    this.pageIndex.set(0);
    this.load();
  }

  resetFilters() {
    this.filters = { q: '', code: '', status: '', risk: '', from: '', to: '', tags: '' };
    this.pageIndex.set(0);
    this.load();
  }

  changeStatus(row: MerchantVM, status: MerchantVM['status']) {
    this.api.patchStatus(row.id, status).subscribe({
      next: () => {
        this.snack.open('وضعیت پذیرنده بروزرسانی شد.', undefined, { duration: 3000 });
        this.load();
      },
      error: (err) => {
        const msg = err?.error?.message || 'خطا در تغییر وضعیت.';
        this.snack.open(msg, undefined, { duration: 5000 });
      },
    });
  }

  remove(row: MerchantVM) {
    this.api.remove(row.id).subscribe({
      next: () => {
        this.snack.open('پذیرنده حذف شد.', undefined, { duration: 3000 });
        this.load();
      },
      error: (err) => {
        const msg = err?.error?.message || 'خطا در حذف پذیرنده.';
        this.snack.open(msg, undefined, { duration: 5000 });
      },
    });
  }

  private load() {
    this.loading = true;
    this.api.list({
      page: 1,
      pageSize: 100,
      q: this.filters.q || undefined,
      code: this.filters.code || undefined,
      status: this.filters.status || undefined,
      riskLevel: this.filters.risk || undefined,
      from: this.filters.from || undefined,
      to: this.filters.to || undefined,
      tags: this.filters.tags || undefined,
    }).subscribe({
      next: (res) => {
        this.items.set(res.data.items.map((m) => this.mapMerchant(m)));
        this.total.set(res.data.total);
        this.loading = false;
      },
      error: (err) => {
        this.items.set([]);
        this.total.set(0);
        this.loading = false;
        const msg = err?.error?.message || 'خطا در دریافت اطلاعات.';
        this.snack.open(msg, undefined, { duration: 5000 });
      },
    });
  }

  private mapMerchant(m: MerchantDto): MerchantVM {
    return {
      id: m._id,
      code: m.code,
      businessName: m.businessName,
      legalName: m.legalName,
      ownerFullName: m.ownerFullName,
      contactPerson: m.contactPerson || m.ownerFullName,
      mobile: m.mobile,
      email: m.email,
      status: m.status,
      risk: m.riskLevel,
      gateways: m.webhookCount || 0,
      createdAt: new Date(m.createdAt).toLocaleDateString('fa-IR'),
      tags: m.tags || [],
    };
  }
}
