import { Component, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatButtonModule } from '@angular/material/button';
import { MatSelectModule } from '@angular/material/select';
import { ActivatedRoute, Router } from '@angular/router';
import { TranslatePipe } from '@ngx-translate/core';
import { MerchantApiService } from '../merchant-api.service';

@Component({
  selector: 'app-merchant-upsert',
  standalone: true,
  imports: [CommonModule, ReactiveFormsModule, MatFormFieldModule, MatInputModule, MatButtonModule, MatSelectModule, TranslatePipe],
  template: `
  <section class="container">
    <h1>{{ isEdit ? ('pages.merchants.edit' | translate) : ('pages.merchants.create' | translate) }}</h1>

    <form [formGroup]="form" (ngSubmit)="onSubmit()" class="form-grid">
      <mat-form-field appearance="outline">
        <mat-label>{{ 'merchant.businessName' | translate }}</mat-label>
        <input matInput formControlName="businessName" required>
      </mat-form-field>

      <mat-form-field appearance="outline">
        <mat-label>{{ 'merchant.legalName' | translate }}</mat-label>
        <input matInput formControlName="legalName" required>
      </mat-form-field>

      <mat-form-field appearance="outline">
        <mat-label>{{ 'merchant.ownerFullName' | translate }}</mat-label>
        <input matInput formControlName="ownerFullName" required>
      </mat-form-field>

      <mat-form-field appearance="outline">
        <mat-label>{{ 'merchant.nationalId' | translate }}</mat-label>
        <input matInput formControlName="nationalId" required>
      </mat-form-field>

      <mat-form-field appearance="outline">
        <mat-label>{{ 'merchant.registrationNumber' | translate }}</mat-label>
        <input matInput formControlName="registrationNumber" required>
      </mat-form-field>

      <mat-form-field appearance="outline">
        <mat-label>{{ 'merchant.economicCode' | translate }}</mat-label>
        <input matInput formControlName="economicCode">
      </mat-form-field>

      <mat-form-field appearance="outline">
        <mat-label>{{ 'merchant.contactPerson' | translate }}</mat-label>
        <input matInput formControlName="contactPerson" required>
      </mat-form-field>

      <mat-form-field appearance="outline">
        <mat-label>{{ 'merchant.mobile' | translate }}</mat-label>
        <input matInput formControlName="mobile" required>
      </mat-form-field>

      <mat-form-field appearance="outline">
        <mat-label>{{ 'merchant.email' | translate }}</mat-label>
        <input matInput formControlName="email" required type="email">
      </mat-form-field>

      <mat-form-field appearance="outline">
        <mat-label>{{ 'merchant.website' | translate }}</mat-label>
        <input matInput formControlName="website">
      </mat-form-field>

      <mat-form-field appearance="outline" class="full">
        <mat-label>{{ 'merchant.description' | translate }}</mat-label>
        <textarea matInput formControlName="description" rows="3"></textarea>
      </mat-form-field>

      <mat-form-field appearance="outline">
        <mat-label>{{ 'merchant.riskLevel' | translate }}</mat-label>
        <mat-select formControlName="riskLevel">
          <mat-option value="low">{{ 'merchant.risk_low' | translate }}</mat-option>
          <mat-option value="medium">{{ 'merchant.risk_medium' | translate }}</mat-option>
          <mat-option value="high">{{ 'merchant.risk_high' | translate }}</mat-option>
          <mat-option value="critical">{{ 'merchant.risk_critical' | translate }}</mat-option>
        </mat-select>
      </mat-form-field>

      <mat-form-field appearance="outline">
        <mat-label>{{ 'merchant.tags' | translate }}</mat-label>
        <input matInput formControlName="tagsCsv" placeholder="VIP, High Risk">
      </mat-form-field>

      <div class="actions full">
        <button mat-flat-button color="primary" type="submit" [disabled]="form.invalid">{{ 'common.save' | translate }}</button>
      </div>
    </form>
  </section>
  `,
  styles: [`.container{padding:16px}.form-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}.full{grid-column:1/-1}.actions{display:flex;justify-content:flex-end}`]
})
export class MerchantUpsert {
  private fb = inject(FormBuilder);
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private api = inject(MerchantApiService);

  isEdit = false;
  id: string | null = null;

  form = this.fb.group({
    businessName: ['', Validators.required],
    legalName: ['', Validators.required],
    ownerFullName: ['', Validators.required],
    nationalId: ['', Validators.required],
    registrationNumber: ['', Validators.required],
    economicCode: [''],
    contactPerson: ['', Validators.required],
    mobile: ['', Validators.required],
    email: ['', [Validators.required, Validators.email]],
    website: [''],
    description: [''],
    riskLevel: ['low'],
    tagsCsv: ['']
  });

  ngOnInit(){
    this.id = this.route.snapshot.paramMap.get('id');
    this.isEdit = !!this.id;
    if(this.isEdit && this.id){
      this.api.get(this.id).subscribe(r => {
        const m = r.data.merchant;
        this.form.patchValue({
          ...m,
          tagsCsv: (m.tags || []).join(', ')
        });
      });
    }
  }

  onSubmit(){
    const v = this.form.value as any;
    const tags = (v.tagsCsv as string).split(',').map((s: string) => s.trim()).filter(Boolean);
    delete v.tagsCsv;
    const payload = { ...v, tags };
    if(this.isEdit && this.id){
      this.api.update(this.id, payload).subscribe(() => this.router.navigate(['/merchants', this.id!]));
    } else {
      this.api.create(payload).subscribe(r => this.router.navigate(['/merchants', r.data.merchant._id]));
    }
  }
}
