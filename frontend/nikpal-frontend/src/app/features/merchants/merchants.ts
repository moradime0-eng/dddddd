import { Component } from '@angular/core';
import { FeaturePreview } from '../../shared/components/feature-preview/feature-preview';

@Component({
  selector: 'app-merchants',
  standalone: true,
  imports: [FeaturePreview],
  template: `
    <app-feature-preview titleKey="pages.merchants.title" descriptionKey="pages.merchants.description" icon="storefront"></app-feature-preview>
  `
})
export class Merchants {}
