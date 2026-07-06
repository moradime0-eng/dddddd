import { CommonModule } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatMenuModule } from '@angular/material/menu';
import { MatTableModule } from '@angular/material/table';
import { MatCheckboxModule } from '@angular/material/checkbox';
import { MatPaginatorModule, PageEvent } from '@angular/material/paginator';
import { MatChipsModule } from '@angular/material/chips';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { MatDividerModule } from '@angular/material/divider';
import { MatSidenavModule } from '@angular/material/sidenav';
import { MatDialog, MatDialogModule } from '@angular/material/dialog';
import { FormsModule } from '@angular/forms';

import { PageHeader } from '../../../shared/components/page-header/page-header';
import { StatCard } from '../../../shared/components/stat-card/stat-card';
import { EmptyState } from '../../../shared/components/empty-state/empty-state';
import { StatusBadge } from '../../../shared/components/status-badge/status-badge';
import { SectionTitle } from '../../../shared/components/section-title/section-title';
import { Skeleton } from '../../../shared/components/skeleton/skeleton';
import { MerchantCreateDialog } from './dialogs/merchant-create.dialog';
import { MerchantApiService, MerchantDto } from '../merchant-api.service';

interface MerchantVM {
  id: string;
  code: string;
  businessName: string;
  contactPerson: string;
  mobile: string;
  status: 'active'|'pending'|'kyc_pending'|'suspended'|'rejected'|'archived';
  risk: 'low'|'medium'|'high'|'critical';
  gateways: number;
  lastTxn: string;
  createdAt: string;
  tags: string[];
}

function statusToBadge(status: MerchantVM['status']): { label: string; variant: 'success'|'warning'|'neutral' }{
  switch(status){
    case 'active': return { label: 'فعال', variant: 'success' };
    case 'kyc_pending': return { label: 'در انتظار احراز هویت', variant: 'warning' };
    case 'pending': return { label: 'در انتظار تایید', variant: 'warning' };
    case 'suspended': return { label: 'تعلیق شده', variant: 'warning' };
    case 'rejected': return { label: 'رد شده', variant: 'neutral' };
    case 'archived': return { label: 'بایگانی شده', variant: 'neutral' };
  }
}

@Component({
  selector: 'app-merchant-ui',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink, MatButtonModule, MatIconModule, MatMenuModule, MatTableModule, MatCheckboxModule, MatPaginatorModule, MatChipsModule, MatFormFieldModule, MatInputModule, MatSelectModule, MatDividerModule, MatSidenavModule, MatDialogModule, PageHeader, StatCard, EmptyState, StatusBadge, SectionTitle, Skeleton],
  template: `
  <section class="container">
    <!-- Page Header -->
    <app-page-header 
      [title]="'پذیرندگان'" 
      [subtitle]="'مدیریت پذیرندگان سامانه نیک پال'"
      [primaryButton]="{ label: 'ایجاد پذیرنده', icon: 'person_add', action: onCreate }"
      [secondaryActions]="[
        { label: 'خروجی', icon: 'file_download', action: onExport },
        { label: 'بازنشانی', icon: 'refresh', action: onRefresh }
      ]"
    />

    <!-- Stats -->
    <div class="stats">
      <app-stat-card icon="groups" [value]="totalCount().toString()" label="کل پذیرندگان" />
      <app-stat-card icon="verified" [value]="activeCount().toString()" label="پذیرندگان فعال" />
      <app-stat-card icon="hourglass" [value]="pendingCount().toString()" label="در انتظار تایید" />
      <app-stat-card icon="report" [value]="suspendedCount().toString()" label="تعلیق شده" />
    </div>

    <!-- Filters -->
    <article class="filter-card mat-elevation-z1">
      <header>
        <h3>فیلترها</h3>
        <button mat-icon-button (click)="filtersCollapsed = !filtersCollapsed"><mat-icon>{{ filtersCollapsed ? 'expand_more' : 'expand_less' }}</mat-icon></button>
      </header>
      <section [class.collapsed]="filtersCollapsed">
        <div class="filter-grid">
          <mat-form-field appearance="outline"><mat-label>جستجو</mat-label><input matInput [(ngModel)]="filters.q"></mat-form-field>
          <mat-form-field appearance="outline"><mat-label>کد پذیرنده</mat-label><input matInput [(ngModel)]="filters.code"></mat-form-field>
          <mat-form-field appearance="outline"><mat-label>وضعیت</mat-label><mat-select [(ngModel)]="filters.status"><mat-option value="">همه</mat-option><mat-option value="active">فعال</mat-option><mat-option value="pending">در انتظار تایید</mat-option><mat-option value="kyc_pending">در انتظار احراز هویت</mat-option><mat-option value="suspended">تعلیق شده</mat-option><mat-option value="rejected">رد شده</mat-option><mat-option value="archived">بایگانی شده</mat-option></mat-select></mat-form-field>
          <mat-form-field appearance="outline"><mat-label>سطح ریسک</mat-label><mat-select [(ngModel)]="filters.risk"><mat-option value="">همه</mat-option><mat-option value="low">کم</mat-option><mat-option value="medium">متوسط</mat-option><mat-option value="high">زیاد</mat-option><mat-option value="critical">بحرانی</mat-option></mat-select></mat-form-field>
          <mat-form-field appearance="outline"><mat-label>تاریخ ایجاد (از)</mat-label><input matInput type="date" [(ngModel)]="filters.from"></mat-form-field>
          <mat-form-field appearance="outline"><mat-label>تاریخ ایجاد (تا)</mat-label><input matInput type="date" [(ngModel)]="filters.to"></mat-form-field>
          <mat-form-field appearance="outline" class="full"><mat-label>برچسب‌ها</mat-label><input matInput [(ngModel)]="filters.tags" placeholder="VIP, High Risk"></mat-form-field>
        </div>
        <footer>
          <button mat-stroked-button color="primary" (click)="applyFilters()">اعمال فیلتر</button>
          <button mat-button (click)="resetFilters()">حذف فیلتر</button>
        </footer>
      </section>
    </article>

    <!-- Loading Skeletons (design only) -->
    <ng-container *ngIf="loading">
      <div class="stats">
        <app-skeleton height="104px"></app-skeleton>
        <app-skeleton height="104px"></app-skeleton>
        <app-skeleton height="104px"></app-skeleton>
        <app-skeleton height="104px"></app-skeleton>
      </div>
      <article class="filter-card filter-card--skeleton mat-elevation-z1">
        <app-skeleton height="24px" width="30%"></app-skeleton>
        <div class="skeleton-gap"></div>
        <app-skeleton height="48px"></app-skeleton>
      </article>
      <div class="table-wrap table-wrap--skeleton">
        <app-skeleton height="40px"></app-skeleton>
        <app-skeleton height="40px"></app-skeleton>
        <app-skeleton height="40px"></app-skeleton>
        <app-skeleton height="40px"></app-skeleton>
      </div>
    </ng-container>

    <!-- Table -->
    <div class="table-wrap" *ngIf="!loading">
      <table mat-table [dataSource]="pagedItems()" class="table" matSort>
        <ng-container matColumnDef="select">
          <th mat-header-cell *matHeaderCellDef><mat-checkbox (change)="toggleAll($event)"></mat-checkbox></th>
          <td mat-cell *matCellDef="let row"><mat-checkbox [(ngModel)]="row.selected"></mat-checkbox></td>
        </ng-container>
        
        <ng-container matColumnDef="code">
          <th mat-header-cell *matHeaderCellDef>کد پذیرنده</th>
          <td mat-cell *matCellDef="let row">{{ row.code }}</td>
        </ng-container>
        
        <ng-container matColumnDef="businessName">
          <th mat-header-cell *matHeaderCellDef>نام کسب و کار</th>
          <td mat-cell *matCellDef="let row">{{ row.businessName }}</td>
        </ng-container>
        
        <ng-container matColumnDef="contactPerson">
          <th mat-header-cell *matHeaderCellDef>نام مسئول</th>
          <td mat-cell *matCellDef="let row">{{ row.contactPerson }}</td>
        </ng-container>
        
        <ng-container matColumnDef="mobile">
          <th mat-header-cell *matHeaderCellDef>شماره موبایل</th>
          <td mat-cell *matCellDef="let row">{{ row.mobile }}</td>
        </ng-container>
        
        <ng-container matColumnDef="status">
          <th mat-header-cell *matHeaderCellDef>وضعیت</th>
          <td mat-cell *matCellDef="let row"><app-status-badge [label]="statusToBadge(row.status).label" [variant]="statusToBadge(row.status).variant"/></td>
        </ng-container>
        
        <ng-container matColumnDef="risk">
          <th mat-header-cell *matHeaderCellDef>سطح ریسک</th>
          <td mat-cell *matCellDef="let row">{{ row.risk }}</td>
        </ng-container>
        
        <ng-container matColumnDef="gateways">
          <th mat-header-cell *matHeaderCellDef>تعداد درگاه‌ها</th>
          <td mat-cell *matCellDef="let row">{{ row.gateways }}</td>
        </ng-container>
        
        <ng-container matColumnDef="lastTxn">
          <th mat-header-cell *matHeaderCellDef>آخرین تراکنش</th>
          <td mat-cell *matCellDef="let row">{{ row.lastTxn }}</td>
        </ng-container>
        
        <ng-container matColumnDef="createdAt">
          <th mat-header-cell *matHeaderCellDef>تاریخ ایجاد</th>
          <td mat-cell *matCellDef="let row">{{ row.createdAt }}</td>
        </ng-container>
        
        <ng-container matColumnDef="actions">
          <th mat-header-cell *matHeaderCellDef>عملیات</th>
          <td mat-cell *matCellDef="let row">
            <button mat-button color="primary" (click)="openDrawer(row)">مشاهده</button>
            <button mat-button [routerLink]="['/merchants', row.id, 'edit']">ویرایش</button>
            <button mat-button>یادداشت‌ها</button>
            <button mat-icon-button [matMenuTriggerFor]="more"><mat-icon>more_vert</mat-icon></button>
            <mat-menu #more="matMenu">
              <button mat-menu-item (click)="changeStatus(row, row.status === 'active' ? 'suspended' : 'active')">فعال/تعلیق</button>
              <button mat-menu-item (click)="remove(row)">حذف</button>
              <button mat-menu-item>بیشتر...</button>
            </mat-menu>
          </td>
        </ng-container>

        <tr mat-header-row *matHeaderRowDef="displayed"></tr>
        <tr mat-row *matRowDef="let row; columns: displayed;" class="data-row"></tr>
      </table>

      <mat-paginator [length]="total()" [pageSize]="pageSize()" [pageIndex]="pageIndex()" (page)="onPage($event)"></mat-paginator>
    </div>

    <!-- Drawer -->
    <mat-sidenav-container class="drawer-container">
      <mat-sidenav #drawer [opened]="drawerOpen()" position="end" mode="over" class="detail-drawer">
        <header>
          <h3>{{ selected()?.businessName }}</h3>
          <button mat-icon-button (click)="closeDrawer()"><mat-icon>close</mat-icon></button>
        </header>
        <section class="drawer-section">
          <app-section-title title="اطلاعات کلی" />
          <div class="kv"><span>کد:</span><strong>{{ selected()?.code }}</strong></div>
          <div class="kv"><span>وضعیت:</span><app-status-badge [label]="statusToBadge(selected()!.status).label" [variant]="statusToBadge(selected()!.status).variant"/></div>
          <div class="kv"><span>سطح ریسک:</span><strong>{{ selected()?.risk }}</strong></div>
        </section>
        <mat-divider />
        <section class="drawer-section">
          <app-section-title title="اطلاعات تماس" />
          <div class="kv"><span>مسئول:</span><strong>{{ selected()?.contactPerson }}</strong></div>
          <div class="kv"><span>موبایل:</span><strong>{{ selected()?.mobile }}</strong></div>
        </section>
        <mat-divider />
        <section class="drawer-section">
          <app-section-title title="آخرین فعالیت‌ها" />
          <ul class="timeline">
            <li>ایجاد پذیرنده — 1402/02/19</li>
            <li>تغییر وضعیت به فعال — 1402/02/21</li>
            <li>افزودن برچسب VIP — 1402/03/01</li>
          </ul>
        </section>
      </mat-sidenav>
      <mat-sidenav-content></mat-sidenav-content>
    </mat-sidenav-container>

    <!-- Empty/Error/Loading States (design only) -->
    <ng-container *ngIf="filtered().length === 0">
      <app-empty-state title="هیچ پذیرنده‌ای یافت نشد." actionLabel="ایجاد پذیرنده جدید"></app-empty-state>
    </ng-container>
  </section>
  `,
  styles: [
    `.container{padding:16px;display:flex;flex-direction:column;gap:16px}`,
    `.stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:16px}`,
    `.filter-card{border-radius:16px;padding:12px 12px 8px;background:#fff;border:1px solid #e5e7eb}`,
    `.filter-card--skeleton{padding:16px}`,
    `.skeleton-gap{height:12px}`,
    `.table-wrap--skeleton{padding:12px;display:grid;gap:10px}`,
    `.filter-card header{display:flex;align-items:center;justify-content:space-between}`,
    `.filter-card section.collapsed{display:none}`,
    `.filter-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin:12px 0}`,
    `.filter-grid .full{grid-column:1/-1}`,
    `.filter-card footer{display:flex;gap:8px;justify-content:flex-end}`,
    `.table-wrap{background:#fff;border:1px solid #e5e7eb;border-radius:16px;overflow:auto}`,
    `table.table{width:100%}`,
    `tr.data-row:hover{background:#fafafa}`,
    `.drawer-container{position:relative;z-index:2}`,
    `.detail-drawer{width:420px;padding:8px;border-radius:16px 0 0 16px}`,
    `.detail-drawer header{display:flex;align-items:center;justify-content:space-between}`,
    `.drawer-section{padding:8px 4px}`,
    `.kv{display:flex;align-items:center;gap:8px;margin:6px 0}`,
    `.timeline{margin:0;padding-inline-start:16px}`,
    `@media (max-width: 1200px){ .stats{grid-template-columns:repeat(2,minmax(0,1fr))} .filter-grid{grid-template-columns:repeat(2,minmax(0,1fr))} }`
  ]
})
export class MerchantUIPage {
  displayed = ['select','code','businessName','contactPerson','mobile','status','risk','gateways','lastTxn','createdAt','actions'];
  items = signal<MerchantVM[]>([]);
  total = signal(0);
  filtersCollapsed = false;
  filters = { q: '', code: '', status: '', risk: '', from: '', to: '', tags: '' };
  pageIndex = signal(0);
  pageSize = signal(10);
  drawerOpen = signal(false);
  selected = signal<MerchantVM | null>(null);
  loading = false;

  private dialog = inject(MatDialog);
  private api = inject(MerchantApiService);

  totalCount = computed(() => this.total());
  activeCount = computed(() => this.items().filter(m => m.status === 'active').length);
  pendingCount = computed(() => this.items().filter(m => m.status === 'pending' || m.status === 'kyc_pending').length);
  suspendedCount = computed(() => this.items().filter(m => m.status === 'suspended').length);
  onCreate = () => {
    this.dialog.open(MerchantCreateDialog, { width: '720px' }).afterClosed().subscribe((payload) => {
      if (!payload) return;
      this.api.create(payload).subscribe(() => this.load());
    });
  };
  onExport = () => {};
  onRefresh = () => this.load();

  ngOnInit(){ this.load(); }

  statusToBadge = statusToBadge;

  filtered(){
    const f = this.filters;
    return this.items().filter(m => {
      if (f.q && !m.businessName.includes(f.q) && !m.code.includes(f.q) && !m.contactPerson.includes(f.q)) return false;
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

  pagedItems(){
    const start = this.pageIndex() * this.pageSize();
    return this.filtered().slice(start, start + this.pageSize());
  }

  onPage(e: PageEvent){
    this.pageIndex.set(e.pageIndex);
    this.pageSize.set(e.pageSize);
    this.load();
  }

  toggleAll(ev: any){
    const checked = ev.checked;
    this.items.update(arr => arr.map(m => ({ ...m, selected: checked })) as any);
  }

  openDrawer(row: MerchantVM){ this.selected.set(row); this.drawerOpen.set(true); }
  closeDrawer(){ this.drawerOpen.set(false); this.selected.set(null); }

  applyFilters(){ this.pageIndex.set(0); this.load(); }
  resetFilters(){ this.filters = { q: '', code: '', status: '', risk: '', from: '', to: '', tags: '' }; this.pageIndex.set(0); this.load(); }

  changeStatus(row: MerchantVM, status: MerchantVM['status']) {
    this.api.patchStatus(row.id, status).subscribe(() => this.load());
  }

  remove(row: MerchantVM) {
    this.api.remove(row.id).subscribe(() => this.load());
  }

  private load(){
    this.loading = true;
    this.api.list({
      page: this.pageIndex() + 1,
      pageSize: this.pageSize(),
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
      error: () => { this.items.set([]); this.total.set(0); this.loading = false; },
    });
  }

  private mapMerchant(m: MerchantDto): MerchantVM {
    return {
      id: m._id,
      code: m.code,
      businessName: m.businessName,
      contactPerson: m.contactPerson || m.ownerFullName,
      mobile: m.mobile,
      status: m.status,
      risk: m.riskLevel,
      gateways: m.webhookCount || 0,
      lastTxn: '—',
      createdAt: new Date(m.createdAt).toLocaleDateString('fa-IR'),
      tags: m.tags || [],
    };
  }
}
