import { Component } from '@angular/core';
import { FeaturePreview } from '../../shared/components/feature-preview/feature-preview';

@Component({
  selector: 'app-reports',
  standalone: true,
  imports: [FeaturePreview],
  template: `
    <app-feature-preview titleKey="pages.reports.title" descriptionKey="pages.reports.description" icon="monitoring"></app-feature-preview>
  `
})
export class Reports {}
