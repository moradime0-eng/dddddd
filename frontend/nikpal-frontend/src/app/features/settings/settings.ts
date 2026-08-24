import { Component } from '@angular/core';
import { FeaturePreview } from '../../shared/components/feature-preview/feature-preview';
import { DeveloperSettings } from '../payment-debug/developer-settings';
import { SettlementSettings } from '../settlements/settlement-settings';

@Component({
  selector: 'app-settings',
  standalone: true,
  imports: [FeaturePreview, DeveloperSettings, SettlementSettings],
  template: `
    <div class="settings-page">
      <app-feature-preview titleKey="pages.settings.title" descriptionKey="pages.settings.description" icon="tune"></app-feature-preview>
      <app-settlement-settings />
      <app-developer-settings />
    </div>
  `,
  styles: [`
    .settings-page { max-width: 800px; margin: 0 auto; padding: 0 16px; }
  `]
})
export class Settings {}
