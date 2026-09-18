import { CommonModule } from '@angular/common';
import { Component, inject, signal } from '@angular/core';
import { FormsModule, ReactiveFormsModule, FormBuilder, Validators } from '@angular/forms';
import { MatCardModule } from '@angular/material/card';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatSlideToggleModule } from '@angular/material/slide-toggle';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { MatSnackBar, MatSnackBarModule } from '@angular/material/snack-bar';
import { HttpClient } from '@angular/common/http';
import { Router, RouterLink } from '@angular/router';
import { TranslatePipe } from '@ngx-translate/core';

@Component({
  selector: 'app-merchant-payment-create',
  standalone: true,
  imports: [
    CommonModule, FormsModule, ReactiveFormsModule, RouterLink, TranslatePipe,
    MatCardModule, MatFormFieldModule, MatInputModule, MatButtonModule,
    MatIconModule, MatSlideToggleModule, MatProgressSpinnerModule, MatSnackBarModule,
  ],
  template: `
    <section class="page-shell">
      <div class="header-row">
        <div>
          <p class="eyebrow">{{ 'merchant.payment.eyebrow' | translate }}</p>
          <h1>{{ 'merchant.payment.title' | translate }}</h1>
        </div>
      </div>

      <mat-card class="form-card">
        <form [formGroup]="form" (ngSubmit)="submit()">
          <div class="form-grid">
            <mat-form-field appearance="outline">
              <mat-label>{{ 'merchant.payment.amount' | translate }}</mat-label>
              <input matInput type="number" formControlName="amount" placeholder="100000" />
              <mat-icon matSuffix>payments</mat-icon>
              @if (form.get('amount')?.hasError('required') && form.get('amount')?.touched) {
                <mat-error>{{ 'merchant.payment.amountRequired' | translate }}</mat-error>
              }
              @if (form.get('amount')?.hasError('min') && form.get('amount')?.touched) {
                <mat-error>{{ 'merchant.payment.amountMin' | translate }}</mat-error>
              }
            </mat-form-field>

            <div class="toggle-row">
              <mat-icon>dns</mat-icon>
              <div>
                <div class="toggle-label">{{ 'merchant.payment.internalResultLabel' | translate }}</div>
                <div class="toggle-hint">{{ 'merchant.payment.internalResultHint' | translate }}</div>
              </div>
              <mat-slide-toggle formControlName="useInternalResult" color="primary" style="margin-inline-start: auto;" (change)="onInternalResultToggle()"></mat-slide-toggle>
            </div>

            @if (!form.get('useInternalResult')?.value) {
              <mat-form-field appearance="outline">
                <mat-label>{{ 'merchant.payment.callbackUrl' | translate }}</mat-label>
                <input matInput formControlName="callbackUrl" placeholder="https://example.com/callback" />
                <mat-icon matSuffix>link</mat-icon>
                @if (form.get('callbackUrl')?.hasError('required') && form.get('callbackUrl')?.touched) {
                  <mat-error>{{ 'merchant.payment.callbackUrlRequired' | translate }}</mat-error>
                }
                @if (form.get('callbackUrl')?.hasError('pattern') && form.get('callbackUrl')?.touched) {
                  <mat-error>{{ 'merchant.payment.callbackUrlInvalid' | translate }}</mat-error>
                }
              </mat-form-field>
            }

            <mat-form-field appearance="outline">
              <mat-label>{{ 'merchant.payment.description' | translate }}</mat-label>
              <textarea matInput formControlName="description" rows="2" placeholder="{{ 'merchant.payment.descriptionHint' | translate }}"></textarea>
              <mat-icon matSuffix>description</mat-icon>
            </mat-form-field>

            <div class="info-box">
              <mat-icon>info</mat-icon>
              <div>
                <strong>{{ 'merchant.payment.autoGateway' | translate }}</strong>
                <p>{{ 'merchant.payment.autoGatewayHint' | translate }}</p>
              </div>
            </div>

            @if (loading()) {
              <div class="loading-row">
                <mat-spinner diameter="28"></mat-spinner>
                <span>{{ 'merchant.payment.creating' | translate }}</span>
              </div>
            }

            @if (paymentUrl()) {
              <div class="result-box">
                <div class="result-header">
                  <mat-icon class="success-icon">check_circle</mat-icon>
                  <strong>{{ 'merchant.payment.success' | translate }}</strong>
                </div>
                <div class="result-row">
                  <label>{{ 'merchant.payment.authority' | translate }}</label>
                  <code>{{ authority() }}</code>
                </div>
                <div class="result-actions">
                  <a mat-flat-button color="primary" [href]="paymentUrl()" target="_blank">
                    <mat-icon>open_in_new</mat-icon>
                    {{ 'merchant.payment.goToPayment' | translate }}
                  </a>
                  <button mat-stroked-button type="button" (click)="copyUrl()">
                    <mat-icon>content_copy</mat-icon>
                    {{ 'merchant.payment.copyUrl' | translate }}
                  </button>
                  <button mat-stroked-button type="button" (click)="resetForm()">
                    <mat-icon>add</mat-icon>
                    {{ 'merchant.payment.newPayment' | translate }}
                  </button>
                </div>
              </div>
            }

            @if (!paymentUrl()) {
              <div class="form-actions">
                <button mat-flat-button color="primary" type="submit" [disabled]="loading() || form.invalid">
                  <mat-icon>add_payment</mat-icon>
                  {{ 'merchant.payment.submit' | translate }}
                </button>
              </div>
            }
          </div>
        </form>
      </mat-card>
    </section>
  `,
  styles: [`
    :host { display: block; }
    .page-shell { max-width: 640px; display: flex; flex-direction: column; gap: 24px; }
    .eyebrow { margin: 0 0 4px; color: #64748b; font-size: 0.78rem; font-weight: 600; letter-spacing: 0.05em; text-transform: uppercase; }
    h1 { margin: 0; font-size: 1.6rem; font-weight: 800; color: #0f172a; }
    .form-card { padding: 28px; border-radius: 18px; border: 1px solid #e2e8f0; }
    .form-grid { display: flex; flex-direction: column; gap: 16px; }
    .form-actions { display: flex; justify-content: flex-end; margin-top: 8px; }
    .form-actions button { border-radius: 14px; min-height: 46px; }

    .toggle-row {
      display: flex; align-items: center; gap: 12px;
      padding: 14px 16px; background: #f8fafc; border-radius: 12px;
      border: 1px solid #e2e8f0;
    }
    .toggle-row mat-icon { color: #f59e0b; flex-shrink: 0; }
    .toggle-label { font-size: 0.85rem; font-weight: 600; color: #334155; }
    .toggle-hint { font-size: 0.72rem; color: #94a3b8; }
      padding: 14px 16px; border-radius: 12px;
      background: #eff6ff; border: 1px solid #bfdbfe;
    }
    .info-box mat-icon { color: #3b82f6; flex-shrink: 0; margin-top: 2px; }
    .info-box strong { display: block; font-size: 0.85rem; color: #1e40af; margin-bottom: 2px; }
    .info-box p { margin: 0; font-size: 0.78rem; color: #3b82f6; }

    .loading-row { display: flex; align-items: center; gap: 12px; padding: 16px 0; color: #64748b; font-size: 0.9rem; }

    .result-box {
      background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 14px;
      padding: 20px; display: flex; flex-direction: column; gap: 14px;
    }
    .result-header { display: flex; align-items: center; gap: 8px; }
    .result-header strong { color: #166534; font-size: 1rem; }
    .success-icon { color: #22c55e; }
    .result-row { display: flex; align-items: center; gap: 10px; }
    .result-row label { font-size: 0.78rem; font-weight: 600; color: #166534; min-width: 80px; }
    .result-row code { background: #dcfce7; border: 1px solid #bbf7d0; border-radius: 8px; padding: 4px 10px; font-family: monospace; font-size: 0.82rem; direction: ltr; color: #166534; }
    .result-actions { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 4px; }
    .result-actions a, .result-actions button { border-radius: 10px; }
  `]
})
export class MerchantPaymentCreate {
  private readonly fb = inject(FormBuilder);
  private readonly http = inject(HttpClient);
  private readonly snack = inject(MatSnackBar);

  readonly loading = signal(false);
  readonly paymentUrl = signal<string | null>(null);
  readonly authority = signal<string | null>(null);

  readonly form = this.fb.nonNullable.group({
    amount: [null as number | null, [Validators.required, Validators.min(1000)]],
    callbackUrl: [''],
    description: [''],
    useInternalResult: [true],
  });

  onInternalResultToggle(): void {
    const ctrl = this.form.get('callbackUrl');
    if (this.form.get('useInternalResult')?.value) {
      ctrl?.clearValidators();
      ctrl?.setValue('');
    } else {
      ctrl?.setValidators([Validators.required, Validators.pattern(/^https?:\/\/.+/)]);
    }
    ctrl?.updateValueAndValidity();
  }

  submit(): void {
    if (this.form.invalid) return;
    this.loading.set(true);
    const { amount, callbackUrl, description, useInternalResult } = this.form.getRawValue();
    const origin = window.location.origin;

    const effectiveCallbackUrl = useInternalResult ? `${origin}/api/v1/payment/callback` : callbackUrl;
    const resultRedirectUrl = useInternalResult ? `${origin}/payment/result` : undefined;

    this.http.post<{ data: { authority: string; paymentUrl: string } }>('/api/v1/merchant/payment', {
      amount,
      callbackUrl: effectiveCallbackUrl,
      resultRedirectUrl,
      description: description || undefined,
    }).subscribe({
      next: (res) => {
        this.authority.set(res.data.authority);
        this.paymentUrl.set(res.data.paymentUrl);
        this.loading.set(false);
      },
      error: (err) => {
        const msg = (err?.error as any)?.message || 'خطا در ایجاد درخواست پرداخت.';
        this.snack.open(msg, undefined, { duration: 5000, panelClass: 'snack-error' });
        this.loading.set(false);
      },
    });
  }

  copyUrl(): void {
    const url = this.paymentUrl();
    if (url) navigator.clipboard.writeText(url);
    this.snack.open('لینک پرداخت کپی شد.', undefined, { duration: 2500 });
  }

  resetForm(): void {
    this.form.reset({ amount: null, callbackUrl: '', description: '', useInternalResult: true });
    this.paymentUrl.set(null);
    this.authority.set(null);
  }
}