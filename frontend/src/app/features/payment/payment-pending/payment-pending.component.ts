import { Component, OnDestroy, OnInit, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { Subject, Subscription, switchMap, takeUntil, timer } from 'rxjs';
import { PaymentService } from '../../../core/services/payment.service';

@Component({
  selector: 'app-payment-pending',
  standalone: true,
  imports: [CommonModule, RouterLink],
  templateUrl: './payment-pending.component.html',
  styleUrl: './payment-pending.component.scss',
})
export class PaymentPendingComponent implements OnInit, OnDestroy {
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private paymentService = inject(PaymentService);
  private destroy$ = new Subject<void>();
  private refreshSubscription?: Subscription;

  paymentId = '';
  message = 'نتیجه پرداخت در حال دریافت است.';
  refreshing = true;
  attempts = 0;
  readonly maxAttempts = 12;

  ngOnInit(): void {
    this.paymentId = this.route.snapshot.queryParamMap.get('paymentId') || '';
    if (!this.paymentId) {
      this.refreshing = false;
      this.message = 'شناسه پرداخت یافت نشد.';
      return;
    }
    this.startRefresh();
  }

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
  }

  retryNow(): void {
    this.attempts = 0;
    this.startRefresh();
  }

  private startRefresh(): void {
    this.refreshSubscription?.unsubscribe();
    this.refreshing = true;
    this.refreshSubscription = timer(0, 5000)
      .pipe(
        takeUntil(this.destroy$),
        switchMap(() => this.paymentService.getPaymentStatus(this.paymentId)),
      )
      .subscribe({
        next: (response) => {
          this.attempts += 1;
          const localStatus = response.data?.localStatus?.toLowerCase();
          const gatewayStatus = response.data?.gatewayStatus?.toUpperCase();
          if (localStatus === 'success') {
            this.router.navigate(['/payment/success'], { queryParams: { paymentId: this.paymentId } });
            return;
          }
          if (localStatus === 'failed' || localStatus === 'canceled' || localStatus === 'expired') {
            this.router.navigate(['/payment/failure'], {
              queryParams: { paymentId: this.paymentId, error: localStatus.toUpperCase() },
            });
            return;
          }
          if (gatewayStatus === 'PAID') {
            this.paymentService
              .verifyPayment(this.paymentId)
              .pipe(takeUntil(this.destroy$))
              .subscribe({
                next: (verification) => {
                  const verificationStatus = verification.data?.status?.toLowerCase();
                  if (verificationStatus === 'success' || verificationStatus === 'paid') {
                    this.router.navigate(['/payment/success'], {
                      queryParams: { paymentId: this.paymentId },
                    });
                  }
                },
              });
          }
          if (this.attempts >= this.maxAttempts) {
            this.stopRefresh('پرداخت هنوز نهایی نشده است. تطبیق خودکار سرور ادامه خواهد داشت.');
          }
        },
        error: () => {
          this.attempts += 1;
          if (this.attempts >= this.maxAttempts) {
            this.stopRefresh('اتصال به سرور نتیجه پرداخت ممکن نشد. بعداً دوباره تلاش کنید.');
          }
        },
      });
  }

  private stopRefresh(message: string): void {
    this.refreshSubscription?.unsubscribe();
    this.refreshSubscription = undefined;
    this.refreshing = false;
    this.message = message;
  }
}
