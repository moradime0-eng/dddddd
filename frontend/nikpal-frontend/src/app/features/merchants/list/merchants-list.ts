import { Component, effect, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { MatTableModule } from '@angular/material/table';
import { MatPaginatorModule, PageEvent } from '@angular/material/paginator';
import { MatIconModule } from '@angular/material/icon';
import { MatButtonModule } from '@angular/material/button';
import { MatChipsModule } from '@angular/material/chips';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { HttpClient } from '@angular/common/http';
import { TranslatePipe } from '@ngx-translate/core';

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
  imports: [CommonModule, MatTableModule, MatPaginatorModule, MatIconModule, MatButtonModule, MatChipsModule, MatFormFieldModule, MatInputModule, FormsModule, RouterLink, TranslatePipe],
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
    </div>

    <table mat-table [dataSource]="data.items" class="mat-elevation-z1">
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
  styles: [`.container{padding:16px}.page-header{display:flex;align-items:center;gap:12px;justify-content:space-between}.filters{margin:12px 0}`]
})
export class MerchantsList {
  private http = inject(HttpClient);
  data: PagedResult<MerchantListItem> = { items: [], total: 0, page: 1, pageSize: 20 };
  displayedColumns = ['code','businessName','status','riskLevel','createdAt'];
  q = '';

  ngOnInit(){ this.reload(); }

  reload(){
    const params: any = { page: this.data.page, pageSize: this.data.pageSize };
    if (this.q) params.q = this.q;
    this.http.get<{ data: PagedResult<MerchantListItem> }>(`/api/merchants`, { params }).subscribe(r => this.data = r.data);
  }

  onPage(e: PageEvent){
    this.data.page = (e.pageIndex ?? 0) + 1;
    this.data.pageSize = e.pageSize ?? 20;
    this.reload();
  }
}
