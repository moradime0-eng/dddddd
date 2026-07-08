import { CommonModule } from '@angular/common';
import { Component, OnInit, OnDestroy, inject, ChangeDetectionStrategy, signal } from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { FormsModule, ReactiveFormsModule, FormBuilder, Validators } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatCardModule } from '@angular/material/card';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatIconModule } from '@angular/material/icon';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { MatSnackBar, MatSnackBarModule } from '@angular/material/snack-bar';
import { TranslatePipe, TranslateService } from '@ngx-translate/core';
import { Subject, takeUntil, finalize } from 'rxjs';

import { MerchantApiService, MerchantFormValue, RiskLevel } from '../merchant-api.service';
import { MerchantSkeleton } from '../components/merchant-skeleton';

@Component({
  selector: 'app-merchant-edit',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    CommonModule, RouterLink, FormsModule, ReactiveFormsModule, TranslatePipe,
    MatButtonModule, MatCardModule, MatFormFieldModule, MatIconModule,
    MatInputModule, MatSelectModule, MatSnackBarModule, MerchantSkeleton
  ],
  template: `
    <section class="page" *ngIf="!loading(); else loadingTpl">
      <header class="edit-header">
        <div>
          <button mat-icon-button routerLink="/merchants" [attr.aria-label]="'merchant.edit.back' | translate"><mat-icon>arrow_back</mat-icon></button>
        </div>
        <div>
          <p class="eyebrow">{{ 'merchant.edit.eyebrow' | translate }}</p>
          <h1>{{ form.get('businessName')?.value }}</h1>
        </div>
      </header>

      <mat-card class="edit-card">
        <form [formGroup]="form" (ngSubmit)="save()" class="edit-form">
          <h3>{{ 'merchant.edit.businessInfo' | translate }}</h3>
          <div class="form-grid">
            <mat-form-field appearance="outline">
              <mat-label>{{ 'merchant.edit.businessName' | translate }}</mat-label>
              <input matInput formControlName="businessName" />
            </mat-form-field>
            <mat-form-field appearance="outline">
              <mat-label>{{ 'merchant.edit.legalName' | translate }}</mat-label>
              <input matInput formControlName="legalName" />
            </mat-form-field>
            <mat-form-field appearance="outline">
              <mat-label>{{ 'merchant.edit.registrationNumber' | translate }}</mat-label>
              <input matInput formControlName="registrationNumber" />
            </mat-form-field>
            <mat-form-field appearance="outline">
              <mat-label>{{ 'merchant.edit.economicCode' | translate }}</mat-label>
              <input matInput formControlName="economicCode" />
            </mat-form-field>
            <mat-form-field appearance="outline">
              <mat-label>{{ 'merchant.edit.website' | translate }}</mat-label>
              <input matInput formControlName="website" />
            </mat-form-field>
            <mat-form-field appearance="outline" class="full-width">
              <mat-label>{{ 'merchant.edit.description' | translate }}</mat-label>
              <textarea matInput formControlName="description" rows="2"></textarea>
            </mat-form-field>
          </div>

          <h3>{{ 'merchant.edit.ownerContact' | translate }}</h3>
          <div class="form-grid">
            <mat-form-field appearance="outline">
              <mat-label>{{ 'merchant.edit.ownerFullName' | translate }}</mat-label>
              <input matInput formControlName="ownerFullName" />
            </mat-form-field>
            <mat-form-field appearance="outline">
              <mat-label>{{ 'merchant.edit.nationalId' | translate }}</mat-label>
              <input matInput formControlName="nationalId" />
            </mat-form-field>
            <mat-form-field appearance="outline">
              <mat-label>{{ 'merchant.edit.contactPerson' | translate }}</mat-label>
              <input matInput formControlName="contactPerson" />
            </mat-form-field>
            <mat-form-field appearance="outline">
              <mat-label>{{ 'merchant.edit.mobile' | translate }}</mat-label>
              <input matInput formControlName="mobile" dir="ltr" />
            </mat-form-field>
            <mat-form-field appearance="outline">
              <mat-label>{{ 'merchant.edit.email' | translate }}</mat-label>
              <input matInput formControlName="email" dir="ltr" />
            </mat-form-field>
          </div>

          <h3>{{ 'merchant.edit.risk' | translate }}</h3>
          <div class="form-grid">
            <mat-form-field appearance="outline">
              <mat-label>{{ 'merchant.edit.riskLevel' | translate }}</mat-label>
              <mat-select formControlName="riskLevel">
                <mat-option value="low">{{ 'merchant.edit.riskLow' | translate }}</mat-option>
                <mat-option value="medium">{{ 'merchant.edit.riskMedium' | translate }}</mat-option>
                <mat-option value="high">{{ 'merchant.edit.riskHigh' | translate }}</mat-option>
                <mat-option value="critical">{{ 'merchant.edit.riskCritical' | translate }}</mat-option>
              </mat-select>
            </mat-form-field>
            <mat-form-field appearance="outline">
              <mat-label>{{ 'merchant.edit.tags' | translate }}</mat-label>
              <input matInput formControlName="tagsStr" />
            </mat-form-field>
          </div>

          <div class="form-actions">
            <button mat-stroked-button type="button" routerLink="/merchants">{{ 'merchant.edit.cancel' | translate }}</button>
            <button mat-flat-button color="primary" type="submit" [disabled]="form.invalid || saving()">
              {{ saving() ? ('merchant.edit.saving' | translate) : ('merchant.edit.save' | translate) }}
            </button>
          </div>
        </form>
      </mat-card>
    </section>

    <ng-template #loadingTpl>
      <div class="page">
        <merchant-skeleton height="60px"></merchant-skeleton>
        <merchant-skeleton height="400px"></merchant-skeleton>
      </div>
    </ng-template>
  `,
  styles: [`
    :host { display: block; }
    .page { padding: 24px; max-width: 800px; margin: 0 auto; display: flex; flex-direction: column; gap: 20px; }
    .edit-header { display: flex; align-items: center; gap: 12px; }
    .eyebrow { margin: 0; font-size: 0.72rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.1em; color: #00a86b; }
    .edit-header h1 { margin: 0; font-size: 1.4rem; font-weight: 800; color: #0f172a; }
    .edit-card { border-radius: 16px; border: 1px solid #e8ecf1; padding: 24px; }
    .edit-form { display: flex; flex-direction: column; gap: 20px; }
    .edit-form h3 { margin: 0; font-size: 0.95rem; font-weight: 700; color: #0f172a; padding-bottom: 8px; border-bottom: 1px solid #f1f5f9; }
    .form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
    .full-width { grid-column: 1 / -1; }
    .form-actions { display: flex; gap: 12px; justify-content: flex-end; padding-top: 8px; }
    @media (max-width: 600px) {
      .page { padding: 16px; }
      .form-grid { grid-template-columns: 1fr; }
    }
  `]
})
export class MerchantEdit implements OnInit, OnDestroy {
  private fb = inject(FormBuilder);
  private api = inject(MerchantApiService);
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private snack = inject(MatSnackBar);
  private translate = inject(TranslateService);
  private destroy$ = new Subject<void>();

  loading = signal(true);
  saving = signal(false);
  private merchantId = '';

  form = this.fb.group({
    businessName: ['', Validators.required],
    legalName: ['', Validators.required],
    registrationNumber: ['', Validators.required],
    economicCode: [''],
    website: [''],
    description: [''],
    ownerFullName: ['', Validators.required],
    nationalId: ['', Validators.required],
    contactPerson: ['', Validators.required],
    mobile: ['', Validators.required],
    email: ['', [Validators.required, Validators.email]],
    riskLevel: ['low' as RiskLevel],
    tagsStr: ['']
  });

  ngOnInit(): void {
    this.route.paramMap.pipe(takeUntil(this.destroy$)).subscribe(params => {
      const id = params.get('id');
      if (!id) { this.router.navigate(['/merchants']); return; }
      this.merchantId = id;
      this.loadMerchant(id);
    });
  }

  ngOnDestroy(): void { this.destroy$.next(); this.destroy$.complete(); }

  private loadMerchant(id: string): void {
    this.loading.set(true);
    this.api.get(id).pipe(takeUntil(this.destroy$), finalize(() => this.loading.set(false)))
      .subscribe({
        next: (res) => {
          const m = res.data.merchant;
          this.form.patchValue({
            businessName: m.businessName,
            legalName: m.legalName,
            registrationNumber: m.registrationNumber,
            economicCode: m.economicCode || '',
            website: m.website || '',
            description: m.description || '',
            ownerFullName: m.ownerFullName,
            nationalId: m.nationalId,
            contactPerson: m.contactPerson,
            mobile: m.mobile,
            email: m.email,
            riskLevel: m.riskLevel,
            tagsStr: (m.tags || []).join(', ')
          });
        },
        error: () => {
          this.snack.open(this.translate.instant('merchant.edit.loadError'), undefined, { duration: 4000 });
          this.router.navigate(['/merchants']);
        }
      });
  }

  save(): void {
    if (this.form.invalid) return;
    const v = this.form.value;
    const tags = v.tagsStr ? v.tagsStr.split(',').map(t => t.trim()).filter(Boolean) : [];

    const payload: Partial<MerchantFormValue> = {
      businessName: v.businessName!,
      legalName: v.legalName!,
      registrationNumber: v.registrationNumber!,
      economicCode: v.economicCode || undefined,
      website: v.website || undefined,
      description: v.description || undefined,
      ownerFullName: v.ownerFullName!,
      nationalId: v.nationalId!,
      contactPerson: v.contactPerson!,
      mobile: v.mobile!,
      email: v.email!,
      riskLevel: (v.riskLevel || 'low') as RiskLevel,
      tags
    };

    this.saving.set(true);
    this.api.update(this.merchantId, payload).subscribe({
      next: () => {
        this.snack.open(this.translate.instant('merchant.edit.success'), undefined, { duration: 3000 });
        this.router.navigate(['/merchants', this.merchantId]);
      },
      error: (err) => {
        this.saving.set(false);
        const msg = err?.error?.message || this.translate.instant('merchant.edit.error');
        this.snack.open(msg, undefined, { duration: 5000 });
      }
    });
  }
}