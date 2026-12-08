import { Component, OnInit, OnDestroy, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { Subject, takeUntil } from 'rxjs';
import { PaymentService } from '../../../core/services/payment.service';

export interface PaymentDetail {
  orderNumber: string;
  finalAmount: number;
  paidAt: string;
  status: string;
  courses?: { title: string }[];
}

type ViewState = 'loading' | 'success' | 'error' | 'no-data';

@Component({
  selector: 'app-payment-success',
  standalone: true,
  imports: [CommonModule, RouterLink],
  templateUrl: './payment-success.component.html',
  styleUrls: ['./payment-success.component.scss'],
})
export class PaymentSuccessComponent implements OnInit, OnDestroy {
  private route = inject(ActivatedRoute);
  private paymentService = inject(PaymentService);
  private destroy$ = new Subject<void>();

  paymentDetails: PaymentDetail | null = null;
  viewState: ViewState = 'loading';
  copiedField: string | null = null;

  ngOnInit(): void {
    this.loadVerifiedPaymentDetails();
  }

  private loadVerifiedPaymentDetails(): void {
    const paymentId = this.route.snapshot.queryParamMap.get('paymentId')?.trim() || '';

    if (!paymentId) {
      this.viewState = 'no-data';
      return;
    }

    if (!/^[0-9a-fA-F]{24}$/.test(paymentId)) {
      this.viewState = 'error';
      return;
    }

    this.viewState = 'loading';
    this.paymentService
      .getPaymentDetails(paymentId)
      .pipe(takeUntil(this.destroy$))
      .subscribe({
        next: (res: any) => {
          const details = res?.data ?? res;
          if (!details || String(details.status || '').toLowerCase() !== 'success') {
            this.paymentDetails = null;
            this.viewState = 'error';
            return;
          }

          const courses =
            Array.isArray(details.courses) && details.courses.length > 0
              ? details.courses
              : Array.isArray(details.items)
                ? details.items
                    .map((it: any) =>
                      it?.course?.title ? { title: String(it.course.title) } : null,
                    )
                    .filter(Boolean)
                : [];

          this.paymentDetails = {
            ...details,
            courses,
          };
          this.viewState = 'success';
        },
        error: () => {
          this.paymentDetails = null;
          this.viewState = 'error';
        },
      });
  }

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
  }

  copyToClipboard(value: string, field: string): void {
    navigator.clipboard.writeText(value).then(() => {
      this.copiedField = field;
      setTimeout(() => (this.copiedField = null), 2000);
    });
  }

  retry(): void {
    this.loadVerifiedPaymentDetails();
  }
}