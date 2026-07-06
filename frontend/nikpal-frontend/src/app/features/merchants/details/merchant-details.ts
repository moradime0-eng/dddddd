import { Component, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { TranslatePipe } from '@ngx-translate/core';
import { MatChipsModule } from '@angular/material/chips';
import { MatSnackBar, MatSnackBarModule } from '@angular/material/snack-bar';
import { BreadcrumbService } from '../../../core/services/breadcrumbs.service';
import { FormsModule } from '@angular/forms';
import { MerchantApiService, MerchantDto, MerchantNote, TimelineEntry } from '../merchant-api.service';

@Component({
  selector: 'app-merchant-details',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink, MatButtonModule, MatIconModule, MatChipsModule, MatSnackBarModule, TranslatePipe],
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
        <p><strong>{{ 'merchant.status' | translate }}:</strong> <mat-chip selected>{{ m.status }}</mat-chip></p>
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
      <ul class="timeline" *ngIf="timeline.length; else noTimeline">
        <li *ngFor="let t of timeline">{{ t.title }} — {{ t.at | date:'medium' }}</li>
      </ul>
      <ng-template #noTimeline><p>{{ 'common.noData' | translate }}</p></ng-template>
    </section>

    <section>
      <h3>{{ 'merchant.notes' | translate }}</h3>
      <div class="notes">
        <form (submit)="addNote()">
          <input [(ngModel)]="noteTitle" name="title" placeholder="{{ 'notes.title' | translate }}" required>
          <input [(ngModel)]="noteContent" name="content" placeholder="{{ 'notes.content' | translate }}" required>
          <button mat-stroked-button color="primary" type="submit">{{ 'notes.add' | translate }}</button>
        </form>
        <ul>
          <li *ngFor="let n of notes">{{ n.title }} — {{ n.content }}</li>
        </ul>
      </div>
    </section>
  </section>
  `,
  styles: [`.container{padding:16px}.page-header{display:flex;align-items:center;gap:12px;justify-content:space-between}.grid{display:grid;grid-template-columns:1fr 1fr;gap:16px}.notes form{display:flex;gap:8px;margin:8px 0}.timeline{margin:0;padding-inline-start:16px}`]
})
export class MerchantDetails {
  private route = inject(ActivatedRoute);
  private api = inject(MerchantApiService);
  private snack = inject(MatSnackBar);
  private breadcrumbs = inject(BreadcrumbService);
  merchant: MerchantDto | null = null;
  notes: MerchantNote[] = [];
  timeline: TimelineEntry[] = [];
  noteTitle = '';
  noteContent = '';

  ngOnInit(){
    const id = this.route.snapshot.paramMap.get('id');
    if(id){
      this.breadcrumbs.set([{ label: 'خانه', url: '/' }, { label: 'پذیرندگان', url: '/merchants' }, { label: 'جزییات' }]);
      this.api.get(id).subscribe(r => this.merchant = r.data.merchant);
      this.api.listNotes(id).subscribe(r => this.notes = r.data.notes);
      this.api.timeline(id).subscribe(r => this.timeline = r.data.timeline);
    }
  }

  addNote(){
    const id = this.route.snapshot.paramMap.get('id');
    if(!id) return false;
    const payload = { title: this.noteTitle, content: this.noteContent };
    this.api.addNote(id, payload).subscribe({
      next: () => {
        this.snack.open('یادداشت افزوده شد', undefined, { duration: 2000 });
        this.noteTitle = ''; this.noteContent = '';
        this.api.listNotes(id).subscribe(r => this.notes = r.data.notes);
      },
      error: () => this.snack.open('خطا در افزودن یادداشت', undefined, { duration: 3000 })
    });
    return false;
  }
}
