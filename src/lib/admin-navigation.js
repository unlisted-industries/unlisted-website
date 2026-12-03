export const workspaceSections = [
  { key: 'finance', label: 'Finance', description: 'Track paid revenue and order value.' },
  { key: 'marketing', label: 'Marketing', description: 'Review store traffic, conversion, and promotions.' },
];

export const websiteSections = [
  { key: 'orders', label: 'Orders' },
  { key: 'returns', label: 'Returns & exchanges', children: [
    { key: 'exchanges', label: 'Bosta exchanges' },
  ] },
  { key: 'products', label: 'Products', children: [
    { key: 'collections', label: 'Collections' },
    { key: 'inventory', label: 'Stock Management' },
  ] },
  { key: 'customers', label: 'Customers' },
  { key: 'online-store', label: 'Online Store' },
];
