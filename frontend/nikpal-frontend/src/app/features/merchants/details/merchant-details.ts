import { Component, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { HttpClient } from '@angular/common/http';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { TranslatePipe } from '@ngx-translate/core';

@Component({
  selector: 'app-merchant-details',
  standalone: true,
  imports: [CommonModule, RouterLink, MatButtonModule, MatIconModule, TranslatePipe],
  template: `
  <section class="container" *ngIf="merchant as m">
    <header class="page-header">
      <h1>{{ m.businessName }} ({{ m.code }})</h1>
      <a mat-stroked-button color="primary" [routerLink]="['/merchants', m._id, 'edit']"><mat-icon>edit</mat-icon> {{ 'common.edit' | translate }}</a>
    </header>

    <div class="grid">
      <div>
        <h3>{{ 'merchant.general' | translate }}</h3>
        <p><strong>{{ 'merchant.legalName' | translate }}:</strong> {{ m.legalName }}</p>
        <p><strong>{{ 'merchant.nationalId' | translate }}:</strong> {{ m.nationalId }}</p>
        <p><strong>{{ 'merchant.registrationNumber' | translate }}:</strong> {{ m.registrationNumber }}</p>
        <p><strong>{{ 'merchant.status' | translate }}:</strong> {{ m.status }}</p>
        <p><strong>{{ 'merchant.riskLevel' | translate }}:</strong> {{ m.riskLevel }}</p>
      </div>
      <div>
        <h3>{{ 'merchant.contacts' | translate }}</h3>
        <p><strong>{{ 'merchant.contactPerson' | translate }}:</strong> {{ m.contactPerson }}</p>
        <p><strong>{{ 'merchant.mobile' | translate }}:</strong> {{ m.mobile }}</p>
        <p><strong>{{ 'merchant.email' | translate }}:</strong> {{ m.email }}</p>
        <p><strong>{{ 'merchant.website' | translate }}:</strong> {{ m.website }}</p>
      </div>
    </div>

    <section>
      <h3>{{ 'merchant.timeline' | translate }}</h3>
      <p>{{ 'common.comingSoon' | translate }}</p>
    </section>
  </section>
  `,
  styles: [`.container{padding:16px}.page-header{display:flex;align-items:center;gap:12px;justify-content:space-between}.grid{display:grid;grid-template-columns:1fr 1fr;gap:16px}`]
})
export class MerchantDetails {
  private route = inject(ActivatedRoute);
  private http = inject(HttpClient);
  merchant: any;

  ngOnInit(){
    const id = this.route.snapshot.paramMap.get('id');
    if(id){
      this.http.get<{ data: { merchant: any } }>(`/api/merchants/${id}`).subscribe(r => this.merchant = r.data.merchant);
    }
  }
}
