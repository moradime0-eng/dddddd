import { Injectable } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable } from 'rxjs';

export interface SettlementBatch {
  _id: string;
  merchantId: string;
  businessDate: string;
  amount: number;
  transactionCount: number;
  status: 'PREPARED' | 'PROCESSING' | 'SETTLED' | 'FAILED' | 'CANCELLED';
  referenceNumber?: string;
  failureReason?: string;
  createdAt: string;
  processingStartedAt?: string;
  settledAt?: string;
}

export interface SettlementSummary {
  prepared: number;
  processing: number;
  settledToday: number;
  pendingAmount: number;
}

export interface SettlementListResponse {
  items: SettlementBatch[];
  total: number;
  page: number;
  pageSize: number;
}

export interface SettlementRunResult {
  businessDate: string;
  eligibleCount: number;
  merchantCount: number;
  batches: Array<{
    merchantId: string;
    businessName: string;
    transactionCount: number;
    amount: number;
  }>;
  skipped: boolean;
  reason?: string;
}

@Injectable({ providedIn: 'root' })
export class SettlementService {
  private baseUrl = '/api/v1/settlements';

  constructor(private http: HttpClient) {}

  list(params: {
    page?: number;
    pageSize?: number;
    merchantId?: string;
    status?: string;
    dateFrom?: string;
    dateTo?: string;
    amountMin?: number;
    amountMax?: number;
  }): Observable<{ data: SettlementListResponse }> {
    const qp: any = {};
    if (params.page) qp.page = params.page;
    if (params.pageSize) qp.pageSize = params.pageSize;
    if (params.merchantId) qp.merchantId = params.merchantId;
    if (params.status) qp.status = params.status;
    if (params.dateFrom) qp.dateFrom = params.dateFrom;
    if (params.dateTo) qp.dateTo = params.dateTo;
    if (params.amountMin !== undefined) qp.amountMin = params.amountMin;
    if (params.amountMax !== undefined) qp.amountMax = params.amountMax;
    return this.http.get<{ data: SettlementListResponse }>(this.baseUrl, { params: qp });
  }

  getById(id: string): Observable<{ data: SettlementBatch }> {
    return this.http.get<{ data: SettlementBatch }>(`${this.baseUrl}/${id}`);
  }

  summary(): Observable<{ data: SettlementSummary }> {
    return this.http.get<{ data: SettlementSummary }>(`${this.baseUrl}/summary`);
  }

  runNow(): Observable<{ data: SettlementRunResult }> {
    return this.http.post<{ data: SettlementRunResult }>(`${this.baseUrl}/run`, {});
  }

  confirm(id: string, referenceNumber?: string): Observable<{ message: string }> {
    return this.http.post<{ message: string }>(`${this.baseUrl}/${id}/confirm`, {
      referenceNumber: referenceNumber || undefined,
    });
  }

  fail(id: string, reason?: string): Observable<{ message: string }> {
    return this.http.post<{ message: string }>(`${this.baseUrl}/${id}/fail`, {
      reason: reason || undefined,
    });
  }
}
