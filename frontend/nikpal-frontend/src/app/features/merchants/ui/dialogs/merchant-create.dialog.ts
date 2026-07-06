import { CommonModule } from '@angular/common';
import { Component, inject } from '@angular/core';
import { ReactiveFormsModule, FormBuilder, Validators } from '@angular/forms';
import { MatDialogModule, MatDialogRef } from '@angular/material/dialog';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatChipsModule } from '@angular/material/chips';
import { MatSelectModule } from '@angular/material/select';
import { MatButtonModule } from '@angular/material/button';

@Component({
  selector: 'app-merchant-create-dialog',
  standalone: true,
  imports: [CommonModule, ReactiveFormsModule, MatDialogModule, MatFormFieldModule, MatInputModule, MatChipsModule, MatSelectModule, MatButtonModule],
  template: `
  <h2 mat-dialog-title>ایجاد پذیرنده</h2>
  <form [formGroup]="form" class="grid" (ngSubmit)="close()">
    <mat-form-field appearance="outline"><mat-label>نام کسب و کار</mat-label><input matInput formControlName="businessName" required><mat-error *ngIf="form.get('businessName')?.invalid">نام کسب و کار الزامی است.</mat-error></mat-form-field>
    <mat-form-field appearance="outline"><mat-label>نام حقوقی</mat-label><input matInput formControlName="legalName" required><mat-error *ngIf="form.get('legalName')?.invalid">نام حقوقی الزامی است.</mat-error></mat-form-field>
    <mat-form-field appearance="outline"><mat-label>نام مالک</mat-label><input matInput formControlName="ownerFullName" required><mat-error *ngIf="form.get('ownerFullName')?.invalid">نام مالک الزامی است.</mat-error></mat-form-field>
    <mat-form-field appearance="outline"><mat-label>شناسه ملی</mat-label><input matInput formControlName="nationalId" required><mat-error *ngIf="form.get('nationalId')?.invalid">شناسه ملی معتبر وارد کنید.</mat-error></mat-form-field>
    <mat-form-field appearance="outline"><mat-label>شماره ثبت</mat-label><input matInput formControlName="registrationNumber" required><mat-error *ngIf="form.get('registrationNumber')?.invalid">شماره ثبت الزامی است.</mat-error></mat-form-field>
    <mat-form-field appearance="outline"><mat-label>کد اقتصادی</mat-label><input matInput formControlName="economicCode"></mat-form-field>
    <mat-form-field appearance="outline"><mat-label>نام مسئول</mat-label><input matInput formControlName="contactPerson" required><mat-error *ngIf="form.get('contactPerson')?.invalid">نام مسئول الزامی است.</mat-error></mat-form-field>
    <mat-form-field appearance="outline"><mat-label>موبایل</mat-label><input matInput formControlName="mobile" required><mat-error *ngIf="form.get('mobile')?.invalid">شماره موبایل معتبر وارد کنید.</mat-error></mat-form-field>
    <mat-form-field appearance="outline"><mat-label>ایمیل</mat-label><input matInput formControlName="email" required type="email"><mat-error *ngIf="form.get('email')?.invalid">ایمیل معتبر وارد کنید.</mat-error></mat-form-field>
    <mat-form-field appearance="outline"><mat-label>وب سایت</mat-label><input matInput formControlName="website"></mat-form-field>
    <mat-form-field appearance="outline"><mat-label>سطح ریسک</mat-label><mat-select formControlName="riskLevel"><mat-option value="low">کم</mat-option><mat-option value="medium">متوسط</mat-option><mat-option value="high">زیاد</mat-option><mat-option value="critical">بحرانی</mat-option></mat-select></mat-form-field>
    <mat-form-field appearance="outline" class="full"><mat-label>توضیحات</mat-label><textarea matInput formControlName="description" rows="3"></textarea></mat-form-field>
    <mat-form-field appearance="outline" class="full"><mat-label>برچسب‌ها</mat-label><input matInput formControlName="tagsCsv" placeholder="VIP, High Risk"></mat-form-field>
    <div class="actions full">
      <button mat-stroked-button mat-dialog-close type="button">انصراف</button>
      <button mat-flat-button color="primary" type="submit" [disabled]="form.invalid">ایجاد</button>
    </div>
  </form>
  `,
  styles: [`.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.full{grid-column:1/-1}.actions{display:flex;justify-content:flex-end;gap:8px}`]
})
export class MerchantCreateDialog {
  private ref = inject(MatDialogRef<MerchantCreateDialog>);
  private fb = inject(FormBuilder);

  form = this.fb.group({
    businessName: ['', Validators.required],
    legalName: ['', Validators.required],
    ownerFullName: ['', Validators.required],
    nationalId: ['', [Validators.required]],
    registrationNumber: ['', Validators.required],
    economicCode: [''],
    contactPerson: ['', Validators.required],
    mobile: ['', [Validators.required, Validators.pattern(/^09\d{9}$/)]],
    email: ['', [Validators.required, Validators.email]],
    website: [''],
    riskLevel: ['low'],
    description: [''],
    tagsCsv: ['']
  });

  close(){
    const v = this.form.value as any;
    const tags = (v.tagsCsv as string).split(',').map((s: string) => s.trim()).filter(Boolean);
    delete v.tagsCsv;
    // Remove empty optional fields to avoid backend validation issues
    const payload: any = { ...v, tags };
    if (!payload.website) delete payload.website;
    if (!payload.economicCode) delete payload.economicCode;
    if (!payload.description) delete payload.description;
    this.ref.close(payload);
  }
}
