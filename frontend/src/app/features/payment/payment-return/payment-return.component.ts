import { Component, OnInit, OnDestroy, inject, ChangeDetectionStrategy } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Router, RouterLink, ActivatedRoute } from '@angular/router';
import { Subject, takeUntil, timer } from 'rxjs';
import { PaymentService } from '../../../core/services/payment.service';

export type ReturnPhase = 'working' | 'success' | 'error' | 'nothing';

export interface VerificationStep {
  label: string;
  state: 'pending' | 'active' | 'done';
}

@Component({
  selector: 'app-payment-return',
  standalone: true,
  imports: [CommonModule, RouterLink],
  templateUrl: './payment-return.component.html',
  styleUrls: ['./payment-return.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PaymentReturnComponent implements OnInit, OnDestroy {
  private router = inject(Router);
  private route = inject(ActivatedRoute);
  private paymentService = inject(PaymentService);
  private destroy$ = new Subject<void>();
  private paymentId = '';

  phase: ReturnPhase = 'working';
  message = '';
  countdown = 3;

  steps: VerificationStep[] = [
    { label: 'اتصال به درگاه پرداخت', state: 'active' },
    { label: 'تأیید اطلاعات تراکنش در سرور', state: 'pending' },
    { label: 'انتقال به صفحه نتیجه', state: 'pending' },
  ];

  ngOnInit(): void {
    this.paymentId = this.route.snapshot.queryParamMap.get('paymentId') || '';
    this.verify();
  }

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
  }

  retry(): void {
    this.resetState();
    this.verify();
  }

  private verify(): void {
    if (!this.paymentId) {
      this.phase = 'nothing';
      return;
    }

    this.advanceStep(1);
    // The browser never decides success from query parameters.  The backend
    // performs NikPal Verify and returns the mapped local result.
    this.paymentService
      .verifyPayment(this.paymentId)
      .pipe(takeUntil(this.destroy$))
      .subscribe({
        next: (response) => {
          const status = response.data?.status?.toLowerCase();
          if (status === 'success' || status === 'paid') {
            this.advanceStep(2);
            this.onSuccess(response.data.paymentId || this.paymentId);
            return;
          }
          if (status === 'pending') {
            this.router.navigate(['/payment/pending'], {
              queryParams: { paymentId: this.paymentId },
            });
            return;
          }
          this.phase = 'error';
          this.message = 'پرداخت توسط درگاه تأیید نشد.';
        },
        error: (err: any) => {
          this.phase = 'error';
          this.message =
            err?.error?.message ||
            'تأیید پرداخت با خطا مواجه شد؛ لطفاً چند لحظه دیگر دوباره تلاش کنید.';
        },
      });
  }

  private onSuccess(paymentId: string): void {
    this.phase = 'success';
    this.countdown = 3;

    timer(1000, 1000)
      .pipe(takeUntil(this.destroy$))
      .subscribe(() => {
        this.countdown--;
        if (this.countdown <= 0) {
          this.router.navigate(['/payment/success'], { queryParams: { paymentId } });
        }
      });
  }

  private advanceStep(index: number): void {
    this.steps = this.steps.map((step, i) => ({
      ...step,
      state: i < index ? 'done' : i === index ? 'active' : 'pending',
    }));
  }

  private resetState(): void {
    this.phase = 'working';
    this.message = '';
    this.countdown = 3;
    this.steps = this.steps.map((step, i) => ({
      ...step,
      state: i === 0 ? 'active' : 'pending',
    }));
  }
}
