import { CommonModule } from '@angular/common';
import { Component, inject, ChangeDetectionStrategy, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { FormsModule, ReactiveFormsModule, FormBuilder, Validators } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatCardModule } from '@angular/material/card';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatIconModule } from '@angular/material/icon';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { MatSnackBar, MatSnackBarModule } from '@angular/material/snack-bar';
import { MatStepperModule } from '@angular/material/stepper';
import { TranslatePipe, TranslateService } from '@ngx-translate/core';

import { MerchantApiService, MerchantFormValue, RiskLevel } from '../merchant-api.service';

@Component({
  selector: 'app-merchant-create',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    CommonModule, RouterLink, FormsModule, ReactiveFormsModule, TranslatePipe,
    MatButtonModule, MatCardModule, MatFormFieldModule, MatIconModule,
    MatInputModule, MatSelectModule, MatSnackBarModule, MatStepperModule
  ],
  template: `
    <section class="page">
      <header class="wiz-header">
        <div>
          <button mat-icon-button routerLink="/merchants" [attr.aria-label]="'merchant.create.back' | translate"><mat-icon>arrow_back</mat-icon></button>
        </div>
        <div>
          <p class="eyebrow">{{ 'merchant.create.eyebrow' | translate }}</p>
          <h1>{{ 'merchant.create.title' | translate }}</h1>
          <p class="subtitle">{{ 'merchant.create.subtitle' | translate }}</p>
        </div>
      </header>

      <mat-card class="wiz-card">
        <mat-stepper linear #stepper>
          <!-- Step 1: Business -->
          <mat-step [stepControl]="businessForm" [label]="'merchant.create.stepBusiness' | translate">
            <form [formGroup]="businessForm" class="step-form">
              <mat-form-field appearance="outline">
                <mat-label>{{ 'merchant.create.businessName' | translate }}</mat-label>
                <input matInput formControlName="businessName" [placeholder]="'merchant.create.businessNamePlaceholder' | translate" />
                <mat-error *ngIf="businessForm.get('businessName')?.hasError('required')">{{ 'common.required' | translate }}</mat-error>
              </mat-form-field>
              <mat-form-field appearance="outline">
                <mat-label>{{ 'merchant.create.legalName' | translate }}</mat-label>
                <input matInput formControlName="legalName" [placeholder]="'merchant.create.legalNamePlaceholder' | translate" />
                <mat-error *ngIf="businessForm.get('legalName')?.hasError('required')">{{ 'common.required' | translate }}</mat-error>
              </mat-form-field>
              <mat-form-field appearance="outline">
                <mat-label>{{ 'merchant.create.registrationNumber' | translate }}</mat-label>
                <input matInput formControlName="registrationNumber" />
                <mat-error *ngIf="businessForm.get('registrationNumber')?.hasError('required')">{{ 'common.required' | translate }}</mat-error>
              </mat-form-field>
              <mat-form-field appearance="outline">
                <mat-label>{{ 'merchant.create.economicCode' | translate }}</mat-label>
                <input matInput formControlName="economicCode" />
              </mat-form-field>
              <mat-form-field appearance="outline">
                <mat-label>{{ 'merchant.create.website' | translate }}</mat-label>
                <input matInput formControlName="website" [placeholder]="'merchant.create.websitePlaceholder' | translate" />
              </mat-form-field>
              <mat-form-field appearance="outline">
                <mat-label>{{ 'merchant.create.description' | translate }}</mat-label>
                <textarea matInput formControlName="description" rows="2"></textarea>
              </mat-form-field>
              <div class="step-actions">
                <button mat-flat-button color="primary" matStepperNext>{{ 'merchant.create.nextBusiness' | translate }}</button>
              </div>
            </form>
          </mat-step>

          <!-- Step 2: Owner -->
          <mat-step [stepControl]="ownerForm" [label]="'merchant.create.stepOwner' | translate">
            <form [formGroup]="ownerForm" class="step-form">
              <mat-form-field appearance="outline">
                <mat-label>{{ 'merchant.create.ownerFullName' | translate }}</mat-label>
                <input matInput formControlName="ownerFullName" />
                <mat-error *ngIf="ownerForm.get('ownerFullName')?.hasError('required')">{{ 'common.required' | translate }}</mat-error>
              </mat-form-field>
              <mat-form-field appearance="outline">
                <mat-label>{{ 'merchant.create.nationalId' | translate }}</mat-label>
                <input matInput formControlName="nationalId" />
                <mat-error *ngIf="ownerForm.get('nationalId')?.hasError('required')">{{ 'common.required' | translate }}</mat-error>
              </mat-form-field>
              <div class="step-actions">
                <button mat-stroked-button matStepperPrevious>{{ 'common.back' | translate }}</button>
                <button mat-flat-button color="primary" matStepperNext>{{ 'merchant.create.nextOwner' | translate }}</button>
              </div>
            </form>
          </mat-step>

          <!-- Step 3: Contact -->
          <mat-step [stepControl]="contactForm" [label]="'merchant.create.stepContact' | translate">
            <form [formGroup]="contactForm" class="step-form">
              <mat-form-field appearance="outline">
                <mat-label>{{ 'merchant.create.contactPerson' | translate }}</mat-label>
                <input matInput formControlName="contactPerson" />
                <mat-error *ngIf="contactForm.get('contactPerson')?.hasError('required')">{{ 'common.required' | translate }}</mat-error>
              </mat-form-field>
              <mat-form-field appearance="outline">
                <mat-label>{{ 'merchant.create.mobile' | translate }}</mat-label>
                <input matInput formControlName="mobile" dir="ltr" />
                <mat-error *ngIf="contactForm.get('mobile')?.hasError('required')">{{ 'common.required' | translate }}</mat-error>
              </mat-form-field>
              <mat-form-field appearance="outline">
                <mat-label>{{ 'merchant.create.email' | translate }}</mat-label>
                <input matInput formControlName="email" dir="ltr" />
                <mat-error *ngIf="contactForm.get('email')?.hasError('required')">{{ 'common.required' | translate }}</mat-error>
                <mat-error *ngIf="contactForm.get('email')?.hasError('email')">{{ 'common.invalidEmail' | translate }}</mat-error>
              </mat-form-field>
              <div class="step-actions">
                <button mat-stroked-button matStepperPrevious>{{ 'common.back' | translate }}</button>
                <button mat-flat-button color="primary" matStepperNext>{{ 'merchant.create.nextContact' | translate }}</button>
              </div>
            </form>
          </mat-step>

          <!-- Step 4: Risk -->
          <mat-step [stepControl]="riskForm" [label]="'merchant.create.stepRisk' | translate">
            <form [formGroup]="riskForm" class="step-form">
              <mat-form-field appearance="outline">
                <mat-label>{{ 'merchant.create.riskLevel' | translate }}</mat-label>
                <mat-select formControlName="riskLevel">
                  <mat-option value="low">{{ 'merchant.create.riskLow' | translate }}</mat-option>
                  <mat-option value="medium">{{ 'merchant.create.riskMedium' | translate }}</mat-option>
                  <mat-option value="high">{{ 'merchant.create.riskHigh' | translate }}</mat-option>
                  <mat-option value="critical">{{ 'merchant.create.riskCritical' | translate }}</mat-option>
                </mat-select>
              </mat-form-field>
              <mat-form-field appearance="outline">
                <mat-label>{{ 'merchant.create.tags' | translate }}</mat-label>
                <input matInput formControlName="tagsStr" [placeholder]="'merchant.create.tagsPlaceholder' | translate" />
              </mat-form-field>
              <div class="step-actions">
                <button mat-stroked-button matStepperPrevious>{{ 'common.back' | translate }}</button>
                <button mat-flat-button color="primary" matStepperNext>{{ 'merchant.create.nextRisk' | translate }}</button>
              </div>
            </form>
          </mat-step>

          <!-- Step 5: Review -->
          <mat-step [label]="'merchant.create.stepReview' | translate">
            <div class="review">
              <h3>{{ 'merchant.create.reviewTitle' | translate }}</h3>
              <div class="review-grid">
                <div class="review-section">
                  <h4>{{ 'merchant.create.reviewBusiness' | translate }}</h4>
                  <p><strong>{{ 'merchant.create.reviewName' | translate }}:</strong> {{ businessForm.value.businessName }}</p>
                  <p><strong>{{ 'merchant.create.reviewLegal' | translate }}:</strong> {{ businessForm.value.legalName }}</p>
                  <p><strong>{{ 'merchant.create.reviewRegistration' | translate }}:</strong> {{ businessForm.value.registrationNumber }}</p>
                  <p *ngIf="businessForm.value.economicCode"><strong>{{ 'merchant.create.reviewEconomicCode' | translate }}:</strong> {{ businessForm.value.economicCode }}</p>
                  <p *ngIf="businessForm.value.website"><strong>{{ 'merchant.create.reviewWebsite' | translate }}:</strong> {{ businessForm.value.website }}</p>
                </div>
                <div class="review-section">
                  <h4>{{ 'merchant.create.reviewOwner' | translate }}</h4>
                  <p><strong>{{ 'merchant.create.reviewName' | translate }}:</strong> {{ ownerForm.value.ownerFullName }}</p>
                  <p><strong>{{ 'merchant.create.reviewNationalId' | translate }}:</strong> {{ ownerForm.value.nationalId }}</p>
                </div>
                <div class="review-section">
                  <h4>{{ 'merchant.create.reviewContact' | translate }}</h4>
                  <p><strong>{{ 'merchant.create.reviewPerson' | translate }}:</strong> {{ contactForm.value.contactPerson }}</p>
                  <p><strong>{{ 'merchant.create.reviewMobile' | translate }}:</strong> {{ contactForm.value.mobile }}</p>
                  <p><strong>{{ 'merchant.create.reviewEmail' | translate }}:</strong> {{ contactForm.value.email }}</p>
                </div>
                <div class="review-section">
                  <h4>{{ 'merchant.create.reviewRisk' | translate }}</h4>
                  <p><strong>{{ 'merchant.create.reviewLevel' | translate }}:</strong> {{ riskForm.value.riskLevel }}</p>
                  <p *ngIf="riskForm.value.tagsStr"><strong>{{ 'merchant.create.reviewTags' | translate }}:</strong> {{ riskForm.value.tagsStr }}</p>
                </div>
              </div>
              <div class="step-actions">
                <button mat-stroked-button matStepperPrevious>{{ 'common.back' | translate }}</button>
                <button mat-flat-button color="primary" (click)="submit()" [disabled]="submitting()">
                  <mat-icon *ngIf="!submitting()">check</mat-icon>
                  {{ submitting() ? ('merchant.create.creating' | translate) : ('merchant.create.createButton' | translate) }}
                </button>
              </div>
            </div>
          </mat-step>
        </mat-stepper>
      </mat-card>
    </section>
  `,
  styles: [`
    :host { display: block; }
    .page { padding: 24px; max-width: 800px; margin: 0 auto; display: flex; flex-direction: column; gap: 20px; }
    .wiz-header { display: flex; align-items: center; gap: 12px; }
    .eyebrow { margin: 0; font-size: 0.72rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.1em; color: #00a86b; }
    .wiz-header h1 { margin: 0; font-size: 1.4rem; font-weight: 800; color: #0f172a; }
    .subtitle { margin: 4px 0 0; color: #64748b; font-size: 0.85rem; }
    .wiz-card { border-radius: 16px; border: 1px solid #e8ecf1; padding: 8px; }
    .step-form { display: flex; flex-direction: column; gap: 14px; padding: 8px 0; }
    .step-actions { display: flex; gap: 12px; justify-content: flex-end; margin-top: 8px; }
    .review { padding: 8px 0; }
    .review h3 { margin: 0 0 16px; font-size: 1.1rem; font-weight: 700; color: #0f172a; }
    .review-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
    .review-section { background: #f8fafc; border-radius: 12px; padding: 14px; }
    .review-section h4 { margin: 0 0 8px; font-size: 0.8rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em; color: #00a86b; }
    .review-section p { margin: 0 0 4px; font-size: 0.85rem; color: #334155; }
    .review-section p strong { color: #0f172a; }
    @media (max-width: 600px) {
      .page { padding: 16px; }
      .review-grid { grid-template-columns: 1fr; }
    }
  `]
})
export class MerchantCreate {
  private fb = inject(FormBuilder);
  private api = inject(MerchantApiService);
  private router = inject(Router);
  private snack = inject(MatSnackBar);
  private translate = inject(TranslateService);

  submitting = signal(false);

  businessForm = this.fb.group({
    businessName: ['', Validators.required],
    legalName: ['', Validators.required],
    registrationNumber: ['', Validators.required],
    economicCode: [''],
    website: [''],
    description: ['']
  });

  ownerForm = this.fb.group({
    ownerFullName: ['', Validators.required],
    nationalId: ['', Validators.required]
  });

  contactForm = this.fb.group({
    contactPerson: ['', Validators.required],
    mobile: ['', Validators.required],
    email: ['', [Validators.required, Validators.email]]
  });

  riskForm = this.fb.group({
    riskLevel: ['low' as RiskLevel],
    tagsStr: ['']
  });

  submit(): void {
    if (this.businessForm.invalid || this.ownerForm.invalid || this.contactForm.invalid) return;

    const tags = this.riskForm.value.tagsStr
      ? this.riskForm.value.tagsStr.split(',').map(t => t.trim()).filter(Boolean)
      : [];

    const payload: MerchantFormValue = {
      ...(this.businessForm.value as any),
      ...(this.ownerForm.value as any),
      ...(this.contactForm.value as any),
      riskLevel: (this.riskForm.value.riskLevel || 'low') as RiskLevel,
      tags
    };

    this.submitting.set(true);
    this.api.create(payload).subscribe({
      next: (res) => {
        this.snack.open(this.translate.instant('merchant.create.success'), undefined, { duration: 3000 });
        this.router.navigate(['/merchants', res.data.merchant._id]);
      },
      error: (err) => {
        this.submitting.set(false);
        const msg = err?.error?.message || this.translate.instant('merchant.create.error');
        this.snack.open(msg, undefined, { duration: 5000 });
      }
    });
  }
}