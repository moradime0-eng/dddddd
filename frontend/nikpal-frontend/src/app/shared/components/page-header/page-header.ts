import { CommonModule } from '@angular/common';
import { Component, Input } from '@angular/core';

@Component({
  selector: 'app-page-header',
  standalone: true,
  imports: [CommonModule],
  template: `
    <header class="page-header">
      <div>
        <p class="page-header__eyebrow">{{ eyebrow }}</p>
        <h2>{{ title }}</h2>
      </div>
      <div class="page-header__actions">
        <ng-content></ng-content>
      </div>
    </header>
  `,
  styles: [
    `:host { display: block; }`,
    `.page-header { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 18px; }`,
    `.page-header__eyebrow { margin: 0 0 4px; color: #00a86b; font-size: 0.8rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.12em; }`,
    `.page-header h2 { margin: 0; font-size: 1.35rem; color: #14213d; }`,
    `.page-header__actions { display: flex; gap: 8px; }`
  ]
})
export class PageHeader {
  @Input() eyebrow = '';
  @Input() title = '';
}
