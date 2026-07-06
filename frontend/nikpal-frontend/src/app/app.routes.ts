import { Routes } from '@angular/router';
import { authenticatedOnlyGuard, authGuard, guestGuard, loginAvailabilityGuard, setupGuard } from './core/auth/auth.guard';

export const routes: Routes = [
  {
    path: 'auth',
    children: [
      { path: 'initial-setup', canActivate: [setupGuard], loadComponent: () => import('./features/auth/initial-setup/initial-setup').then((m) => m.InitialSetup) },
      { path: 'login', canActivate: [loginAvailabilityGuard, guestGuard], loadComponent: () => import('./features/auth/login/login').then((m) => m.Login) },
      { path: 'forgot-password', canActivate: [guestGuard], loadComponent: () => import('./features/auth/forgot-password/forgot-password').then((m) => m.ForgotPassword) },
      { path: 'change-password', canActivate: [authenticatedOnlyGuard], loadComponent: () => import('./features/auth/change-password/change-password').then((m) => m.ChangePassword) },
      { path: 'locked', loadComponent: () => import('./features/auth/locked/locked').then((m) => m.Locked) },
      { path: 'unauthorized', loadComponent: () => import('./features/auth/unauthorized/unauthorized').then((m) => m.Unauthorized) },
      { path: 'session-expired', loadComponent: () => import('./features/auth/session-expired/session-expired').then((m) => m.SessionExpired) },
      { path: '', redirectTo: 'login', pathMatch: 'full' }
    ]
  },
  {
    path: '',
    canActivate: [authGuard],
    loadComponent: () => import('./layout/app-shell/app-shell').then((m) => m.AppShell),
    children: [
      { path: '', redirectTo: 'dashboard', pathMatch: 'full' },
      { path: 'dashboard', loadComponent: () => import('./features/dashboard/dashboard').then((m) => m.Dashboard) },
      { path: 'merchants', loadComponent: () => import('./features/merchants/ui/merchant-ui.page').then((m) => m.MerchantUIPage) },
      { path: 'merchants/new', loadComponent: () => import('./features/merchants/upsert/merchant-upsert').then((m) => m.MerchantUpsert) },
      { path: 'merchants/:id', loadComponent: () => import('./features/merchants/details/merchant-details').then((m) => m.MerchantDetails) },
      { path: 'merchants/:id/edit', loadComponent: () => import('./features/merchants/upsert/merchant-upsert').then((m) => m.MerchantUpsert) },
      { path: 'transactions', loadComponent: () => import('./features/transactions/transactions').then((m) => m.Transactions) },
      { path: 'settlements', loadComponent: () => import('./features/settlements/settlements').then((m) => m.Settlements) },
      { path: 'reports', loadComponent: () => import('./features/reports/reports').then((m) => m.Reports) },
      { path: 'settings', loadComponent: () => import('./features/settings/settings').then((m) => m.Settings) },
      { path: 'support', loadComponent: () => import('./features/support/support').then((m) => m.Support) }
    ]
  },
  { path: '**', redirectTo: '' }
];
