export interface NavItem {
  labelKey: string;
  route?: string;
  icon: string;
  children?: NavItem[];
  permission?: string;
}

export const MERCHANT_NAV_ITEMS: NavItem[] = [
  { labelKey: 'merchant.dashboard.title', route: '/merchant/dashboard', icon: 'space_dashboard' },
  { labelKey: 'merchant.transactions.title', route: '/merchant/transactions', icon: 'payments' },
  { labelKey: 'merchant.payment.title', route: '/merchant/payment/new', icon: 'add_card' },
  { labelKey: 'merchant.settlements.title', route: '/merchant/settlements', icon: 'account_balance' },
  { labelKey: 'merchant.profile.title', route: '/merchant/profile', icon: 'person' },
  { labelKey: 'merchant.docs.title', route: '/merchant/docs', icon: 'menu_book' },
];

export const NAV_ITEMS: NavItem[] = [
  { labelKey: 'navigation.dashboard', route: '/dashboard', icon: 'space_dashboard' },
  { labelKey: 'navigation.merchants', route: '/merchants', icon: 'storefront' },
  { labelKey: 'navigation.gateways', route: '/gateways', icon: 'lan' },
  { labelKey: 'navigation.transactions', route: '/transactions', icon: 'payments' },
  { labelKey: 'navigation.newPayment', route: '/payments/new', icon: 'add_payment' },
  { labelKey: 'navigation.settlements', route: '/settlements', icon: 'account_balance' },
  { labelKey: 'navigation.settlementReconciliation', route: '/settlements/reconciliation', icon: 'fact_check' },
  { labelKey: 'navigation.settlementRequests', route: '/reports', icon: 'request_quote' },
  { labelKey: 'navigation.reports', route: '/reports', icon: 'monitoring' },
  { labelKey: 'navigation.notifications', route: '/support', icon: 'notifications_active' },
  { labelKey: 'navigation.users', route: '/support', icon: 'group' },
  { labelKey: 'navigation.roles', route: '/support', icon: 'admin_panel_settings' },
  { labelKey: 'navigation.apiKeys', route: '/support', icon: 'vpn_key' },
  { labelKey: 'navigation.webhooks', route: '/support', icon: 'webhook' },
  {
    labelKey: 'navigation.settings',
    icon: 'tune',
    children: [
      { labelKey: 'navigation.generalSettings', route: '/settings', icon: 'settings' },
      { labelKey: 'navigation.security', route: '/support', icon: 'shield' },
      { labelKey: 'navigation.systemLogs', route: '/support', icon: 'description' }
    ]
  },
  { labelKey: 'navigation.docs', route: '/docs', icon: 'menu_book' }
];
