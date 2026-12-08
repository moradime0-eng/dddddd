import { Component, OnInit, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, RouterLink } from '@angular/router';

export interface ErrorInfo {
  code: string;
  title: string;
  description: string;
  suggestion: string;
}

@Component({
  selector: 'app-payment-failure',
  standalone: true,
  imports: [CommonModule, RouterLink],
  templateUrl: './payment-failure.component.html',
  styleUrls: ['./payment-failure.component.scss'],
})
export class PaymentFailureComponent implements OnInit {
  private route = inject(ActivatedRoute);

  rawErrorCode = '';
  paymentId = '';
  orderNumber = '';
  errorInfo: ErrorInfo | null = null;
  copiedField: string | null = null;
  showDetails = false;

  private readonly errorMap: Record<string, Omit<ErrorInfo, 'code'>> = {
    INSUFFICIENT_FUNDS: {
      title: 'موجودی ناکافی',
      description: 'موجودی حساب بانکی شما برای انجام این تراکنش کافی نیست.',
      suggestion: 'لطفاً موجودی حساب خود را بررسی کرده و مجدداً تلاش کنید.',
    },
    CARD_DECLINED: {
      title: 'کارت بانکی رد شد',
      description: 'بانک صادرکننده کارت، این تراکنش را تأیید نکرد.',
      suggestion: 'با بانک خود تماس بگیرید یا از کارت دیگری استفاده کنید.',
    },
    EXPIRED_CARD: {
      title: 'کارت منقضی‌شده',
      description: 'تاریخ انقضای کارت بانکی شما به پایان رسیده است.',
      suggestion: 'لطفاً از کارت معتبر دیگری استفاده کنید.',
    },
    INCORRECT_PIN: {
      title: 'رمز اشتباه',
      description: 'رمز دوم (پویا) واردشده نادرست است.',
      suggestion: 'رمز پویای جدید دریافت کرده و دوباره تلاش کنید.',
    },
    TIMEOUT: {
      title: 'اتمام زمان تراکنش',
      description: 'مهلت انجام تراکنش به پایان رسیده است.',
      suggestion: 'لطفاً دوباره تلاش کنید و فرآیند پرداخت را سریع‌تر تکمیل نمایید.',
    },
    DUPLICATE: {
      title: 'تراکنش تکراری',
      description: 'این تراکنش قبلاً ثبت شده است.',
      suggestion: 'اگر مبلغی کسر شده، طی ۷۲ ساعت به حساب شما بازمی‌گردد.',
    },
    GATEWAY_ERROR: {
      title: 'خطای درگاه پرداخت',
      description: 'درگاه بانکی در حال حاضر در دسترس نیست.',
      suggestion: 'چند دقیقه صبر کنید و مجدداً تلاش کنید.',
    },
    CANCELLED: {
      title: 'لغو توسط کاربر',
      description: 'شما فرآیند پرداخت را لغو کردید.',
      suggestion: 'هر زمان که آماده بودید، می‌توانید دوباره اقدام به پرداخت کنید.',
    },
    CANCELED: {
      title: 'لغو توسط کاربر',
      description: 'شما فرآیند پرداخت را لغو کردید.',
      suggestion: 'هر زمان که آماده بودید، می‌توانید دوباره اقدام به پرداخت کنید.',
    },
    VERIFICATION_FAILED: {
      title: 'عدم تأیید پرداخت در درگاه',
      description: 'تراکنش توسط درگاه پرداخت تأیید نشد.',
      suggestion: 'اگر وجهی از حساب شما کسر شده باشد، طبق ضوابط بانکی بازگردانده می‌شود.',
    },
    PENDING_VERIFICATION: {
      title: 'در انتظار تأیید نهایی درگاه',
      description: 'پاسخ نهایی تأیید تراکنش هنوز از درگاه دریافت نشده است.',
      suggestion: 'سیستم به‌صورت خودکار وضعیت سفارش شما را بررسی و به‌روزرسانی می‌کند.',
    },
    PENDING_CHECK: {
      title: 'در حال بررسی وضعیت پرداخت',
      description: 'وضعیت تراکنش شما در صف استعلام خودکار قرار دارد.',
      suggestion: 'لطفاً چند دقیقه دیگر وضعیت سفارش خود را در داشبورد بررسی نمایید.',
    },
    UNDER_REVIEW: {
      title: 'تراکنش در دست بررسی پشتیبانی',
      description: 'این تراکنش جهت بررسی دقیق‌تر مالی در صف بررسی پشتیبانی ثبت شده است.',
      suggestion: 'کد سفارش را نزد خود نگه دارید؛ نتیجه بررسی به شما اطلاع‌رسانی خواهد شد.',
    },
    AMOUNT_MISMATCH: {
      title: 'مغایرت اطلاعات تراکنش',
      description: 'اطلاعات بازگشتی از درگاه با سفارش ثبت‌شده همخوانی نداشت.',
      suggestion: 'تراکنش برای بررسی امنیتی ثبت شد. لطفاً با پشتیبانی تماس بگیرید.',
    },
    NOT_FOUND: {
      title: 'تراکنش یافت نشد',
      description: 'سفارشی متناظر با شناسه بازگشتی از درگاه یافت نشد.',
      suggestion: 'لطفاً فهرست سفارش‌های خود را در داشبورد بررسی کنید.',
    },
    INVALID_PARAMS: {
      title: 'پارامترهای بازگشت نامعتبر',
      description: 'اطلاعات ارسالی در بازگشت از درگاه ناقص یا نامعتبر است.',
      suggestion: 'لطفاً از بخش سفارش‌های من وضعیت خرید خود را بررسی کنید.',
    },
  };

  private readonly defaultError: Omit<ErrorInfo, 'code'> = {
    title: 'پرداخت ناموفق',
    description: 'متأسفانه پرداخت شما انجام نشد. ممکن است مشکل از سمت درگاه بانکی یا شبکه باشد.',
    suggestion: 'لطفاً دوباره تلاش کنید یا با پشتیبانی تماس بگیرید.',
  };

  ngOnInit(): void {
    const qp = this.route.snapshot.queryParamMap;
    this.paymentId = qp.get('paymentId') ?? '';
    this.orderNumber = qp.get('order') ?? '';
    this.rawErrorCode = qp.get('error') ?? qp.get('reason') ?? '';

    const mapped = this.errorMap[this.rawErrorCode.toUpperCase()];
    this.errorInfo = {
      code: this.rawErrorCode,
      ...(mapped ?? this.defaultError),
    };
  }

  copyToClipboard(value: string, field: string): void {
    navigator.clipboard.writeText(value).then(() => {
      this.copiedField = field;
      setTimeout(() => (this.copiedField = null), 2000);
    });
  }

  toggleDetails(): void {
    this.showDetails = !this.showDetails;
  }
}