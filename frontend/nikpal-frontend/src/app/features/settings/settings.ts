import { Component } from '@angular/core';
import { FeaturePreview } from '../../shared/components/feature-preview/feature-preview';

@Component({
  selector: 'app-settings',
  standalone: true,
  imports: [FeaturePreview],
  template: `
    <app-feature-preview titleKey="pages.settings.title" descriptionKey="pages.settings.description" icon="tune"></app-feature-preview>
  `
})
export class Settings {}
