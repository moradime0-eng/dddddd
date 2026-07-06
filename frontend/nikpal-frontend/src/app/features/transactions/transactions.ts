import { Component } from '@angular/core';
import { FeaturePreview } from '../../shared/components/feature-preview/feature-preview';

@Component({
  selector: 'app-transactions',
  standalone: true,
  imports: [FeaturePreview],
  template: `
    <app-feature-preview titleKey="pages.transactions.title" descriptionKey="pages.transactions.description" icon="payments"></app-feature-preview>
  `
})
export class Transactions {}
