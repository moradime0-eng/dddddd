/**
 * 💱 قرارداد واحد پول سیستم مالی — Homayoon
 *
 * ## قرارداد داخلی (ثابت و مستندشده)
 * تمام مبالغ ذخیره‌شده در دیتابیس و محاسبات داخلی به واحد **تومان** هستند:
 *   - Course.price، Payment.finalAmount/totalAmount/discountAmount
 *   - Wallet.balance/totalDeposited/totalWithdrawn/totalSpent
 *   - WalletTransaction.amount، Enrollment.pricePaid
 *   - پیام‌ها/برچسب‌های UI: «تومان»
 *
 * ## قرارداد درگاه‌ها (در مرز adapter تبدیل می‌شود)
 *   - NikPal: **ریال** (IRR) — اثبات‌شده از کد و مستندات رسمی NikPal (`nikpal-audit`).
 *
 * ## قاعده طلایی
 * تبدیل واحد **فقط یک بار** و **فقط در مرز درگاه** (`nikpal.service.ts`) انجام می‌شود —
 * نه در کنترلر، نه در فرانت‌اند، نه در callback/verify/کیف پول/گزارش‌ها.
 */

/** نسبت تبدیل: ۱ تومان = ۱۰ ریال */
export const RIAL_PER_TOMAN = 10;

/** حداقل مبلغ مجاز ارسال به درگاه نیک‌پال به ریال (۱,۰۰۰ ریال = ۱۰۰ تومان) */
export const NIKPAL_MIN_AMOUNT_RIAL = 1_000;

/** سقف پیش‌فرض مبلغ مجاز ارسال به درگاه نیک‌پال به ریال (۱,۰۰۰,۰۰۰,۰۰۰ ریال = ۱۰۰ میلیون تومان) */
export const DEFAULT_NIKPAL_MAX_AMOUNT_RIAL = 1_000_000_000;

/** خواندن سقف مجاز ریالی درگاه از تنظیمات محیطی با اعتبارسنجی عدد صحیح ایمن */
export function getNikpalMaxAmountRial(): number {
  const raw = process.env.NIKPAL_MAX_AMOUNT_RIAL;
  if (!raw) return DEFAULT_NIKPAL_MAX_AMOUNT_RIAL;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < NIKPAL_MIN_AMOUNT_RIAL) {
    return DEFAULT_NIKPAL_MAX_AMOUNT_RIAL;
  }
  return parsed;
}

/**
 * تبدیل پایه تومان به ریال (عدد صحیح ایمن غیرمنفی).
 *
 * @throws RangeError اگر مبلغ غیرصحیح، خارج از محدوده safe integer یا منفی باشد
 */
export function tomanToRial(amountToman: number): number {
  if (!Number.isSafeInteger(amountToman)) {
    throw new RangeError(`مبلغ تومانی باید عدد صحیح ایمن باشد: ${amountToman}`);
  }
  if (amountToman < 0) {
    throw new RangeError(`مبلغ تومانی نمی‌تواند منفی باشد: ${amountToman}`);
  }
  const amountRial = amountToman * RIAL_PER_TOMAN;
  if (!Number.isSafeInteger(amountRial)) {
    throw new RangeError(`مبلغ ریالی خارج از محدوده عدد صحیح ایمن است: ${amountRial}`);
  }
  return amountRial;
}

/**
 * تبدیل سخت‌گیرانه مبلغ پرداخت درگاهی (تومان -> ریال) در مرز `createPayment`.
 * علاوه بر صحیح و ایمن بودن، مثبت بودن و قرار داشتن در بازه مجاز درگاه را بررسی می‌کند.
 *
 * @throws RangeError اگر مبلغ صفر/منفی، غیرصحیح یا خارج از بازه مجاز ریالی درگاه باشد
 */
export function toGatewayAmountRial(amountToman: number): number {
  const amountRial = tomanToRial(amountToman);
  if (amountRial <= 0) {
    throw new RangeError(`مبلغ ارسالی به درگاه باید بزرگ‌تر از صفر باشد: ${amountRial}`);
  }
  const maxRial = getNikpalMaxAmountRial();
  if (amountRial < NIKPAL_MIN_AMOUNT_RIAL || amountRial > maxRial) {
    throw new RangeError(
      `مبلغ ریالی درگاه باید بین ${NIKPAL_MIN_AMOUNT_RIAL} تا ${maxRial} ریال باشد: ${amountRial}`,
    );
  }
  return amountRial;
}

/**
 * تبدیل ریال به تومان (فقط برای مقایسه/اعتبارسنجی مبالغ برگشتی درگاه).
 */
export function rialToToman(amountRial: number): number {
  if (!Number.isFinite(amountRial) || amountRial < 0) {
    throw new RangeError(`مبلغ ریالی نامعتبر است: ${amountRial}`);
  }
  return amountRial / RIAL_PER_TOMAN;
}

/**
 * آیا مبلغ ریالیِ درگاه دقیقاً با مبلغ تومانیِ سفارش مطابقت دارد؟
 * هر دو ورودی باید عدد صحیح ایمن و مثبت/غیرمنفی باشند و `amountRial === amountToman * 10`.
 */
export function rialMatchesToman(amountRial: number, amountToman: number): boolean {
  if (!Number.isSafeInteger(amountRial) || !Number.isSafeInteger(amountToman)) return false;
  if (amountRial < 0 || amountToman < 0) return false;
  const expectedRial = amountToman * RIAL_PER_TOMAN;
  if (!Number.isSafeInteger(expectedRial)) return false;
  return amountRial === expectedRial;
}
