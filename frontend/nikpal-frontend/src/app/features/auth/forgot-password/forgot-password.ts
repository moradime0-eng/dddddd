import { Component, inject, signal } from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatCardModule } from '@angular/material/card';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { RouterLink } from '@angular/router';
import { AuthService } from '../../../core/auth/auth.service';

@Component({
  selector: 'app-forgot-password',
  standalone: true,
  imports: [ReactiveFormsModule, RouterLink, MatButtonModule, MatCardModule, MatFormFieldModule, MatInputModule],
  template: `
    <main class="auth-page"><mat-card class="auth-card"><h1>فراموشی رمز عبور</h1><p>شناسه حساب خود را وارد کنید تا راهنمای بازیابی ارسال شود.</p><form [formGroup]="form" (ngSubmit)="submit()"><mat-form-field appearance="outline"><mat-label>نام کاربری، ایمیل یا موبایل</mat-label><input matInput formControlName="identifier" /></mat-form-field><button mat-flat-button color="primary" type="submit" [disabled]="form.invalid">ارسال راهنمای بازیابی</button></form>@if (message()) { <p class="message">{{ message() }}</p> }<a routerLink="/auth/login">بازگشت به ورود</a></mat-card></main>
  `,
  styles: [`:host { display:block; direction:rtl; } .auth-page{min-height:100dvh;display:grid;place-items:center;background:#f3f6f8;padding:24px}.auth-card{width:min(100%,430px);padding:30px;border-radius:26px;text-align:right}form{display:grid;gap:12px}h1{margin:0 0 8px}.message,a{color:#007a51;font-weight:700}`]
})
export class ForgotPassword {
  private readonly fb = inject(FormBuilder);
  private readonly auth = inject(AuthService);
  readonly message = signal('');
  readonly form = this.fb.nonNullable.group({ identifier: ['', Validators.required] });
  submit(): void {
    if (this.form.invalid) return;
    this.auth.forgotPassword(this.form.controls.identifier.value).subscribe(() => this.message.set('در صورت وجود حساب، پیام بازیابی ارسال می‌شود.'));
  }
}
