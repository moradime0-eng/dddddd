import { Component } from '@angular/core';
import { FeaturePreview } from '../../shared/components/feature-preview/feature-preview';

@Component({
  selector: 'app-settlements',
  standalone: true,
  imports: [FeaturePreview],
  template: `
    <app-feature-preview titleKey="pages.settlements.title" descriptionKey="pages.settlements.description" icon="account_balance"></app-feature-preview>
  `
})
export class Settlements {}
