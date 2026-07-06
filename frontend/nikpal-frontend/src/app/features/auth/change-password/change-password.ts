import { Component, inject, signal } from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatCardModule } from '@angular/material/card';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { AuthService } from '../../../core/auth/auth.service';

@Component({ selector: 'app-change-password', standalone: true, imports: [ReactiveFormsModule, MatButtonModule, MatCardModule, MatFormFieldModule, MatInputModule], template: `<main class="page"><mat-card><h1>تغییر رمز عبور</h1><form [formGroup]="form" (ngSubmit)="submit()"><mat-form-field appearance="outline"><mat-label>رمز عبور فعلی</mat-label><input matInput type="password" formControlName="currentPassword"></mat-form-field><mat-form-field appearance="outline"><mat-label>رمز عبور جدید</mat-label><input matInput type="password" formControlName="newPassword"></mat-form-field><button mat-flat-button color="primary" [disabled]="form.invalid">ذخیره رمز عبور</button></form>@if(message()){<p>{{message()}}</p>}</mat-card></main>`, styles: [`:host{direction:rtl}.page{min-height:100dvh;display:grid;place-items:center;background:#f3f6f8}mat-card{width:min(100%,430px);padding:30px;border-radius:26px;text-align:right}form{display:grid;gap:12px}p{color:#007a51}`] })
export class ChangePassword {
  private readonly fb = inject(FormBuilder);
  private readonly auth = inject(AuthService);
  readonly message = signal('');
  readonly form = this.fb.nonNullable.group({ currentPassword: ['', Validators.required], newPassword: ['', [Validators.required, Validators.minLength(10)]] });
  submit(): void { if (this.form.invalid) return; const value = this.form.getRawValue(); this.auth.changePassword(value.currentPassword, value.newPassword).subscribe(() => this.message.set('رمز عبور با موفقیت تغییر کرد.')); }
}
