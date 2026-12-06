import { TestBed } from '@angular/core/testing';
import { HttpClientTestingModule, HttpTestingController } from '@angular/common/http/testing';
import { PaymentService } from './payment.service';
import { environment } from '../../../environments/environment.development';

describe('PaymentService', () => {
  let service: PaymentService;
  let httpMock: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [HttpClientTestingModule],
      providers: [PaymentService],
    });
    service = TestBed.inject(PaymentService);
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => httpMock.verify());

  it('returns the provider URL without rewriting it when creating a payment', () => {
    const providerUrl = 'https://pay.nikpal.ir/checkout/opaque-provider-token';
    let response: any;

    service
      .createPayment({ courseIds: ['course-1'], paymentMethod: 'nikpal' })
      .subscribe((value) => (response = value));

    const request = httpMock.expectOne(`${environment.apiUrl}/payments`);
    expect(request.request.method).toBe('POST');
    expect(request.request.body).toEqual({ courseIds: ['course-1'], paymentMethod: 'nikpal' });
    request.flush({
      success: true,
      data: {
        paymentId: 'local-payment-1',
        orderNumber: 'ORD-1',
        finalAmount: 10000,
        paymentUrl: providerUrl,
        gatewayUrl: providerUrl,
      },
    });

    expect(response.data.paymentUrl).toBe(providerUrl);
    expect(response.data.gatewayUrl).toBe(providerUrl);
  });

  it('posts only the local payment ID to the backend Verify endpoint', () => {
    service.verifyPayment('local/payment?id').subscribe();

    const request = httpMock.expectOne(`${environment.apiUrl}/payments/verify`);
    expect(request.request.method).toBe('POST');
    expect(request.request.body).toEqual({ paymentId: 'local/payment?id' });
    request.flush({
      success: true,
      data: {
        paymentId: 'local-payment-1',
        orderNumber: 'ORD-1',
        status: 'success',
      },
    });
  });

  it('URL-encodes payment IDs for read-only status refresh', () => {
    service.getPaymentStatus('payment/id?opaque=value').subscribe();

    const request = httpMock.expectOne(
      `${environment.apiUrl}/payments/payment%2Fid%3Fopaque%3Dvalue/status`,
    );
    expect(request.request.method).toBe('GET');
    request.flush({
      success: true,
      data: {
        paymentId: 'payment/id?opaque=value',
        localStatus: 'pending',
        gatewayStatus: 'PENDING',
      },
    });
  });
});
