/**
 * Tutorial videos: the single list behind /admin/tutorials, its search, and the
 * "How it works" link in page headers.
 *
 * Videos live on Google Drive (a public "anyone with the link" folder). To add a
 * video: add an entry here with its Drive file ids. A video with no file id yet is
 * listed as "Coming soon" and never suggested from a page header.
 */

export type TutorialSeries =
  | 'Getting started'
  | 'How an order moves'
  | 'Customer Service'
  | 'Marketing'
  | 'Logistics'
  | 'Stock'
  | 'Finance'
  | 'HR'
  | 'Admin';

export interface Tutorial {
  /** Video number, "01", "02"… Also the ?video= value. */
  id: string;
  title: string;
  series: TutorialSeries;
  /** One sentence: what the video teaches. */
  summary: string;
  /** Who it is for, in plain words. */
  audience: string;
  /** Roles it is suggested to first. Empty = everyone. */
  roles: string[];
  /** Words people type when they look for this ("discount", "clock in"). */
  keywords: string[];
  /** Pages it explains: exact paths, or prefixes ending in "/". Drives the header link. */
  routes: string[];
  /** The parts of the video, in order. Searched too. */
  parts: string[];
  /** Google Drive file ids. */
  desktop?: { driveFileId: string; seconds: number };
  mobile?: { driveFileId: string; seconds: number };
}

export const TUTORIALS: Tutorial[] = [
  {
    id: '01',
    desktop: { driveFileId: '1Hr4kiiNgHRtbSK8fRm-1kxQFIhocgtd8', seconds: 123 },
    mobile: { driveFileId: '18u4FtXHIU7NjKaqB_LRgWp2LiX_ste_K', seconds: 172 },
    title: 'Signing in and putting Yannis on your phone',
    series: 'Getting started',
    summary: 'How to sign in, what you see first, and how to put Yannis on your phone like an app.',
    audience: 'All staff',
    roles: [],
    keywords: ['login', 'log in', 'sign in', 'password', 'install', 'app', 'home screen', 'phone', 'android', 'iphone', 'start', 'first day'],
    routes: [],
    parts: [
      'Sign in: use the email address and password HR gave you',
      'What you see first: your home page and your menu',
      'Put Yannis on your home screen',
    ],
  },
  {
    id: '02',
    desktop: { driveFileId: '1BjkfWPpPC-9sVlJOmCw0HkdS01txOFwi', seconds: 219 },
    mobile: { driveFileId: '1ZCkiiDsdPvMpu2EQUS3Jola_HLzdcn0E', seconds: 160 },
    title: 'Finding your way around',
    series: 'Getting started',
    summary: 'The menu, search, notifications, and your own profile and settings.',
    audience: 'All staff',
    roles: [],
    keywords: ['menu', 'navigate', 'search', 'find', 'notification', 'my notifications', 'bell', 'alert', 'profile', 'settings', 'dark mode', 'theme'],
    routes: ['/admin/notifications', '/admin/settings'],
    parts: [
      'The menu: every page your role can use',
      'Search anything: orders, customers, products and pages',
      'Notifications: when an order is assigned or sent back to you',
      'Your profile and settings',
    ],
  },
  {
    id: '03',
    desktop: { driveFileId: '15r5aw_7yfjGFj2EkoaEcWsNOAT9Q5ubK', seconds: 170 },
    mobile: { driveFileId: '14W6Zcjrujv7rzXR5wHxD9OC5K2eCllyS', seconds: 107 },
    title: 'Switching branch, company and country',
    series: 'Getting started',
    summary: 'Choose which branches, company and country you are looking at, and what changes when you do.',
    audience: 'Managers, heads of department and admins',
    roles: ['SUPER_ADMIN', 'ADMIN', 'SUPPORT', 'BRANCH_ADMIN', 'HEAD_OF_CS', 'HEAD_OF_MARKETING', 'HEAD_OF_LOGISTICS', 'FINANCE_OFFICER', 'HR_MANAGER'],
    keywords: ['branch', 'company', 'country', 'switch', 'change branch', '2b21', 'ghana', 'kenya', 'zambia', 'tanzania', 'nigeria', 'currency', 'filter'],
    routes: [],
    parts: [
      'Choose your branches',
      'Switch company',
      'Switch country',
      'If you work in one branch',
    ],
  },
  {
    id: '04',
    desktop: { driveFileId: '1nSTxNPIUA1_MPHRjEBKEdOwDkIi97Wbx', seconds: 104 },
    mobile: { driveFileId: '173yl9vQvXDJBiaKewfC-egB438WOSZXN', seconds: 72 },
    title: 'Checking your attendance',
    series: 'Getting started',
    summary: 'HR marks your attendance every work day. Here is where you see it, and what it means for your pay.',
    audience: 'All staff',
    roles: [],
    keywords: ['attendance', 'clock in', 'clock out', 'absent', 'absence', 'present', 'sick', 'off duty', 'salary', 'pay', 'deduction'],
    routes: ['/attendance/me'],
    parts: [
      'Open your attendance: My Profile, then Attendance',
      'Look back at a month, and what absences mean for your pay',
    ],
  },
  {
    id: '05',
    desktop: { driveFileId: '1W-lDQgNGIpafauN9_ARucEKPCh0jcBNF', seconds: 148 },
    mobile: { driveFileId: '1ssacGpt6oolVBpTRTOEN30whuf9nrtKZ', seconds: 85 },
    title: 'Asking for permission',
    series: 'Getting started',
    summary: 'Some changes need a manager to say yes. How you ask, how a manager answers, and how you see the answer.',
    audience: 'All staff (asking); heads of department and admins (answering)',
    roles: [],
    keywords: ['permission', 'approval', 'approve', 'reject', 'withdraw', 'request', 'price change', 'discount', 'custom price', 'adjust order items'],
    routes: ['/admin/permission-requests'],
    parts: [
      'Ask for a price change, with a reason',
      'Approve or reject in Permission Requests',
      'See the answer on your notifications and the order',
    ],
  },
  {
    id: '06',
    desktop: { driveFileId: '1tiW8rJMm5jAkTnvq8FizXZ63uL0gwrMu', seconds: 170 },
    mobile: { driveFileId: '177G92fu1dTsKCZSqpTITRUcMO3JIUeSF', seconds: 119 },
    title: 'The life of an order',
    series: 'How an order moves',
    summary: 'One order from the moment the customer orders to the moment the cash is in, and who does each step.',
    audience: 'All staff',
    roles: [],
    keywords: [
      'order', 'order status', 'stages', 'lifecycle', 'assign', 'closer', 'call customer', 'confirm order',
      'delivery date', 'assign for delivery', 'logistics location', 'agent assigned', 'mark delivered',
      'delivered', 'remitted', 'cash remittance', 'unconfirmed', 'unassigned', 'how to order',
    ],
    routes: ['/admin/orders/', '/admin/finance/delivery-remittances'],
    parts: [
      'A new order arrives: the Head of CS assigns a closer, and it lands in the Closer\'s list',
      'The closer calls and confirms; the Head of CS sees it',
      'Out for delivery: Logistics follows it to Delivered',
      'The cash comes in: Finance marks it Remitted, and the whole story on one page',
    ],
  },
  {
    id: '07',
    desktop: { driveFileId: '19gJSqgB_Fweq1Vv5Lb9EUCer1jpvoG6g', seconds: 165 },
    mobile: { driveFileId: '1vXmsRlNcZP8EaWWoyJqprUU8H5L76sVI', seconds: 83 },
    title: 'Funnel, offline, cart and follow-up orders',
    series: 'How an order moves',
    summary: 'The kinds of order, where each one comes from, and where to find it.',
    audience: 'CS and Sales staff',
    roles: ['HEAD_OF_CS', 'CS_CLOSER'],
    keywords: [
      'funnel orders', 'offline orders', 'offline order', 'create offline order', 'referral', 'website order',
      'cart orders', 'cart', 'abandoned form', 'follow-up', 'follow up orders', 'delivered follow-up',
      'repeat customer', 'kinds of order', 'order types',
    ],
    routes: [
      '/admin/sales/orders', '/admin/sales/offline-orders', '/admin/sales/cart-orders',
      '/admin/cs/follow-up', '/admin/sales/delivered-follow-up',
    ],
    parts: [
      'Funnel orders: sent from the sales forms on our ads',
      'Offline orders: typed in by CS, and how to create one',
      'Cart orders: forms filled in but never submitted',
      'Follow-up and delivered follow-up orders',
    ],
  },
  {
    id: '08',
    desktop: { driveFileId: '1B4hfX9EBWDRJdU8bM1aujCJjw1nBZrwR', seconds: 151 },
    mobile: { driveFileId: '1J_RygzsYHrRd9p6jBCtKx2ZVmEElZonX', seconds: 92 },
    title: 'Orders in other countries',
    series: 'How an order moves',
    summary: 'Every order has a country and a currency. Why the price must match the customer\'s country.',
    audience: 'CS, Sales and Marketing staff',
    roles: [],
    keywords: [
      'country', 'currency', 'ghana', 'kenya', 'tanzania', 'zambia', 'cedis', 'naira', 'all countries',
      'country switch', 'check number', 'foreign number', 'wrong country', 'ghana price', 'offline order country',
    ],
    routes: [],
    parts: [
      'Every order has a country: the country switch and prices in the local currency',
      'An order for another country: pick the country first, prices follow it',
      'A number from another country: Check number, call first, comment, tell your Head of CS',
    ],
  },
  {
    id: '09',
    desktop: { driveFileId: '17Dik0nrsIISPIjkNmG0CcXVckm1LUH9V', seconds: 111 },
    mobile: { driveFileId: '1CRS9EqyYkXQPBUU9ZrlNtOEh-lATACEj', seconds: 66 },
    title: 'Your dashboard and your orders',
    series: 'Customer Service',
    summary: 'Where a closer\'s day starts: your numbers, the orders waiting for you, and your ranking.',
    audience: 'CS Closers',
    roles: ['CS_CLOSER'],
    keywords: [
      'dashboard', 'my orders', 'to call', 'cr', 'dr', 'confirmation rate', 'delivery rate', 'quick actions',
      'search orders', 'leaderboard', 'ranking', 'this month', 'dates',
    ],
    routes: ['/admin', '/admin/sales/leaderboard'],
    parts: [
      'Your dashboard: total orders, CR and DR, dates, click a number',
      'Your orders: To call, search, open an order',
      'Your ranking on the leaderboard',
    ],
  },
  {
    id: '10',
    desktop: { driveFileId: '1ml22w8Exro08I8uQwsyCknVdapE5weHO', seconds: 106 },
    mobile: { driveFileId: '1w-laoHJVyxjRoYl4mbA4nQ1EvVTj3aZc', seconds: 78 },
    title: 'Calling a customer',
    series: 'Customer Service',
    summary: 'Call from the order, write down what happened, and book a callback when the customer cannot talk.',
    audience: 'CS Closers',
    roles: ['CS_CLOSER'],
    keywords: [
      'call', 'call customer', 'copy number', 'call on my phone', 'comment', 'add comment', 'callback',
      'schedule callback', 'reschedule callback', 'call history', 'not picking', 'unconfirmed',
    ],
    routes: ['/admin/orders/'],
    parts: [
      'Call the customer: copy the number or call on your phone',
      'Write down what happened with Add comment',
      'Call back later with Schedule callback',
    ],
  },
  {
    id: '11',
    desktop: { driveFileId: '1KbSNxfx0yQVc3pKUbr163RWy2CvSAZ94', seconds: 122 },
    mobile: { driveFileId: '1685iFkm2NMbxFoGzYhINqEnlzrj33CDt', seconds: 67 },
    title: 'Confirming an order',
    series: 'Customer Service',
    summary: 'What to check with the customer before you confirm, and what to do when the price is flagged.',
    audience: 'CS Closers',
    roles: ['CS_CLOSER', 'HEAD_OF_CS'],
    keywords: [
      'confirm', 'confirm order', 'delivery date', 'check price', 'price checked', 'flagged price',
      'offer check', 'agreed price', 'confirm now',
    ],
    routes: [],
    parts: [
      'Check items, price, address and day, then confirm with a delivery date',
      'When the price is flagged: agree it, the Head of CS approves, then confirm',
    ],
  },
  {
    id: '12',
    desktop: { driveFileId: '1x8BqKZkeJPTiBYYB2ooEj29XBw3LMXcB', seconds: 115 },
    mobile: { driveFileId: '1mNG4ZlwP64OQbkf6b4tKTm9Dt7Y32Lt7', seconds: 58 },
    title: 'Changing items or price',
    series: 'Customer Service',
    summary: 'Sell more, take back a request, and when a change needs a Head of CS.',
    audience: 'CS Closers and Heads of CS',
    roles: ['CS_CLOSER', 'HEAD_OF_CS'],
    keywords: [
      'adjust order items', 'change quantity', 'change price', 'custom offer', 'upsell', 'sell more',
      'pending approval', 'withdraw request', 'view request', 'item change',
    ],
    routes: [],
    parts: [
      'Sell more: a new quantity and price go to your Head of CS',
      'Take a request back with Withdraw request',
      'When the Head of CS changes items: saved at once',
    ],
  },
  {
    id: '13',
    desktop: { driveFileId: '196g7DZLee1kPYbcrZtS9gecij2O2wGCs', seconds: 90 },
    mobile: { driveFileId: '159R-VBZ8hfO1UcgFaic09NqeNoXOWgpf', seconds: 64 },
    title: 'Rescheduling and editing delivery details',
    series: 'Customer Service',
    summary: 'Fix the address, add delivery notes, and move the delivery day when the customer asks.',
    audience: 'CS Closers',
    roles: ['CS_CLOSER'],
    keywords: [
      'edit order details', 'address', 'delivery address', 'landmark', 'delivery notes', 'reschedule',
      'reschedule delivery', 'delivery date', 'change date', 'customer name',
    ],
    routes: [],
    parts: [
      'Edit order details: address, landmark and delivery notes',
      'Reschedule delivery to a new date',
    ],
  },
  {
    id: '14',
    desktop: { driveFileId: '1LwIp6w8XUXytj8AbpD39eQpXFi-zehUq', seconds: 95 },
    mobile: { driveFileId: '16k7iWwk6gN4Te4c5NzfO1ZhXrXFDwTw-', seconds: 63 },
    title: 'Creating an offline order',
    series: 'Customer Service',
    summary: 'A customer calls you, or a happy customer refers a friend: type the order in yourself.',
    audience: 'CS Closers',
    roles: ['CS_CLOSER'],
    keywords: [
      'offline order', 'create offline order', 'referral', 'referrals', 'phone order', 'type in an order',
      'manual order', 'customer called',
    ],
    routes: ['/admin/sales/offline-orders'],
    parts: [
      'Type in the order: country, customer, category, product and offer',
      'Then treat it like any order',
    ],
  },
  {
    id: '15',
    desktop: { driveFileId: '1cnqV4U66IDXVGsXJeKm75cG5fyrYl7U7', seconds: 86 },
    mobile: { driveFileId: '1mEGaD69CTmRbBcYhhQRX5QyT5XY1GXej', seconds: 50 },
    title: 'Cart orders',
    series: 'Customer Service',
    summary: 'Customers who filled in the form but never pressed submit. Call them like any order.',
    audience: 'CS Closers',
    roles: ['CS_CLOSER'],
    keywords: ['cart', 'cart order', 'abandoned cart', 'did not submit', 'never submitted', 'unsubmitted form'],
    routes: ['/admin/sales/cart-orders'],
    parts: ['What a cart order is', 'Call and confirm'],
  },
  {
    id: '16',
    desktop: { driveFileId: '1hXkAZyGKTH7PD4uItyxkP-9rhl3VUPi1', seconds: 99 },
    mobile: { driveFileId: '1G7DnPNRiU2_1viH3rzQpjTctRanVvuf1', seconds: 48 },
    title: 'Follow-up orders',
    series: 'Customer Service',
    summary: 'A second chance with customers who never confirmed, and repeat orders from delivered customers.',
    audience: 'CS Closers',
    roles: ['CS_CLOSER'],
    keywords: [
      'follow up', 'follow-up', 'follow up order', 'second call', 'never confirmed', 'repeat order',
      'delivered follow-up', 'reorder',
    ],
    routes: ['/admin/cs/follow-up', '/admin/sales/delivered-follow-up'],
    parts: ['Follow Up Orders: a second call, linked to the original order', 'Delivered Follow-Up: repeat orders'],
  },
  {
    id: '17',
    desktop: { driveFileId: '1CZMnlctu3jjRlNRcxqbH4A-pkpzWEmzs', seconds: 96 },
    mobile: { driveFileId: '1ceTM_Ziw_eO7nHBz6_9gbM1jXysZVgLN', seconds: 61 },
    title: 'Duplicates',
    series: 'Customer Service',
    summary: 'An order flagged as a duplicate: compare it, ask the customer, and name the original.',
    audience: 'CS Closers and Heads of CS',
    roles: ['CS_CLOSER', 'HEAD_OF_CS'],
    keywords: ['duplicate', 'flagged as a duplicate', 'compare with original', 'same phone', 'ordered twice', 'double order'],
    routes: [],
    parts: ['A flagged order: compare it, the label changes nothing', 'Find out, then name the original in a comment'],
  },
  {
    id: '18',
    desktop: { driveFileId: '1xY6HPQbEzA4BZBBXmepb2UsoYC_aYyve', seconds: 79 },
    mobile: { driveFileId: '1cGbYvWGBr2lOoH6vEoRD0mi3jhTQdfRG', seconds: 32 },
    title: 'Assigning and reassigning orders',
    series: 'Customer Service',
    summary: 'Share new orders among your closers, and move an order to someone else.',
    audience: 'Heads of CS',
    roles: ['HEAD_OF_CS'],
    keywords: ['assign', 'reassign', 'unassigned', 'assign to sales', 'share orders', 'move order', 'closer away'],
    routes: ['/admin/sales/orders'],
    parts: ['Assign new orders with Assign to Sales', 'Move an order to another closer'],
  },
  {
    id: '19',
    desktop: { driveFileId: '18byIQodO0X9YIgf4M1Wth65VC3BrTDlQ', seconds: 86 },
    mobile: { driveFileId: '1RkJpVq25EM8RPrEo0ehld3VBG_HGK_a8', seconds: 30 },
    title: 'Team analysis and leaderboard',
    series: 'Customer Service',
    summary: 'How your team is doing: totals, each closer’s workload and rates, and the ranking.',
    audience: 'Heads of CS',
    roles: ['HEAD_OF_CS'],
    keywords: ['team analysis', 'team', 'workload', 'backlog', 'confirm rate', 'delivery rate', 'leaderboard', 'ranking', 'performance'],
    routes: ['/admin/sales/team', '/admin/sales/leaderboard'],
    parts: ['Team Analysis: totals and one row per closer', 'Leaderboard: ranked by delivery rate'],
  },
  {
    id: '20',
    desktop: { driveFileId: '15lAoXFutEH7uAAFAvNz-pXslzbpU3MVD', seconds: 85 },
    mobile: { driveFileId: '1b9yQcm4OvpIp2FR3fpS3RmT6aYuVTaTc', seconds: 59 },
    title: 'Approving price and item changes',
    series: 'Customer Service',
    summary: 'What to check before you say yes, and how to say no so the closer knows what to do.',
    audience: 'Heads of CS',
    roles: ['HEAD_OF_CS'],
    keywords: ['approve', 'reject', 'permission requests', 'price change', 'item change', 'pending request', 'approval'],
    routes: ['/admin/permission-requests'],
    parts: ['Check, then approve with a reason', 'Say no, and say why'],
  },
  {
    id: '21',
    desktop: { driveFileId: '1RNsLXeZ2ZOVqX2ikSgC37F36FCRo5xRT', seconds: 82 },
    mobile: { driveFileId: '1xYMDc4RIrSML1Az3sdtJNGu-Shms_06z', seconds: 34 },
    title: 'Message templates',
    series: 'Customer Service',
    summary: 'Ready-made SMS and WhatsApp messages, filled in with each customer’s details.',
    audience: 'Heads of CS and CS Closers',
    roles: ['HEAD_OF_CS', 'CS_CLOSER'],
    keywords: ['template', 'message template', 'whatsapp', 'sms', 'send message', 'customer communication', 'variables'],
    routes: ['/admin/sales/message-templates'],
    parts: ['Write a template: @ words are filled in per order', 'Send one to a customer from the order'],
  },
  {
    id: '22',
    desktop: { driveFileId: '1Lul1GjS_MWYKmIVOPJHwymoXvp9D1wnB', seconds: 87 },
    mobile: { driveFileId: '1dQ_EokCoUCfg2Ce1_UaUZNe15rEf_6BK', seconds: 39 },
    title: 'Your marketing dashboard',
    series: 'Marketing',
    summary: 'Your orders, ad spend, CPA and true ROAS in one place.',
    audience: 'Media Buyers',
    roles: ['MEDIA_BUYER'],
    keywords: ['dashboard', 'cpa', 'roas', 'true roas', 'ad spend', 'marketing dashboard'],
    routes: ['/admin'],
    parts: ['Your numbers: orders, spend, CPA and true ROAS', 'Quick actions and your menu'],
  },
  {
    id: '23',
    desktop: { driveFileId: '1EYe6jd-nALaKHGqnQ09KPfyqDW8zwebB', seconds: 88 },
    mobile: { driveFileId: '1myr7FhiPuE5KM5WQspUW6knWpDld8Lgv', seconds: 33 },
    title: 'Offers',
    series: 'Marketing',
    summary: 'The packages and prices customers choose from on your forms.',
    audience: 'Media Buyers and Stock Managers',
    roles: ['MEDIA_BUYER', 'STOCK_MANAGER'],
    keywords: ['offer', 'offers', 'package', 'price', 'bundle', 'buy 2 get 1'],
    routes: ['/admin/products', '/admin/campaigns'],
    parts: ['The Stock Manager creates an offer', 'The Media Buyer picks it on a form'],
  },
  {
    id: '24',
    desktop: { driveFileId: '1eAj6yATCpfsMMU0Nr1xOdqK86he6IwyB', seconds: 92 },
    mobile: { driveFileId: '1PrYSXAp6269Npqos_kz21PBazUk8Qi3A', seconds: 24 },
    title: 'Building an order form',
    series: 'Marketing',
    summary: 'Offer, country, wording and fields, then the link for your ad.',
    audience: 'Media Buyers',
    roles: ['MEDIA_BUYER'],
    keywords: ['form', 'order form', 'campaign', 'landing page', 'embed', 'link', 'create form'],
    routes: ['/admin/campaigns'],
    parts: ['Build the form with its live preview', 'The link for your ad, and codes for a landing page'],
  },
  {
    id: '25',
    desktop: { driveFileId: '1i-soYDSp21RvM3Rnx76iNu2K0ABsyGxc', seconds: 83 },
    mobile: { driveFileId: '1q3CShDf9GjM93dKt7DGz1yH87C_7tFHW', seconds: 34 },
    title: 'Your orders',
    series: 'Marketing',
    summary: 'Every order from your forms, and what CS did with it.',
    audience: 'Media Buyers',
    roles: ['MEDIA_BUYER'],
    keywords: ['my orders', 'marketing orders', 'order status', 'orders list'],
    routes: ['/admin/marketing/orders'],
    parts: ['The list: totals filter it', 'One order, step by step'],
  },
  {
    id: '26',
    desktop: { driveFileId: '1KzUdm8AwcleXbEJVZlAtCCUFxIA9JsAL', seconds: 92 },
    mobile: { driveFileId: '1OHI2KFm-EucWxh923ze4NiIb5KuRFf8W', seconds: 37 },
    title: 'Form analytics and failed submits',
    series: 'Marketing',
    summary: 'Who saw your form, who ordered, and who tried but could not.',
    audience: 'Media Buyers and Heads of Marketing',
    roles: ['MEDIA_BUYER', 'HEAD_OF_MARKETING'],
    keywords: ['analytics', 'form analytics', 'views', 'conversion', 'failed submit', 'form failures', 'cart'],
    routes: ['/admin/marketing/analytics', '/admin/marketing/analytics/failures'],
    parts: ['Form analytics: from a view to a delivered order', 'Failed submits: who pressed submit but did not get through'],
  },
  {
    id: '27',
    desktop: { driveFileId: '1-YcanAShWXCkvb9FAFFQSIXEEz3V5XSA', seconds: 88 },
    mobile: { driveFileId: '1swk-tAtUF1cikNV4Ihp3lz7q5j8zQrAx', seconds: 38 },
    title: 'Ad spend and expenses',
    series: 'Marketing',
    summary: 'Log what you spent each day; your Head of Marketing approves it.',
    audience: 'Media Buyers and Heads of Marketing',
    roles: ['MEDIA_BUYER', 'HEAD_OF_MARKETING'],
    keywords: ['ad spend', 'expense', 'expenses', 'log spend', 'approve spend', 'pending ads'],
    routes: ['/admin/marketing/expenses'],
    parts: ['Log one line per day', 'The Head of Marketing approves it'],
  },
  {
    id: '28',
    desktop: { driveFileId: '1GfMW1wFJx0NX44mL8Zc2Jp4Q4xFuardV', seconds: 105 },
    mobile: { driveFileId: '13rOR2BbR5kOq6IuQbqqJonAhKR4jBF7T', seconds: 36 },
    title: 'Funding',
    series: 'Marketing',
    summary: 'How ad money reaches you, and how you confirm or dispute it.',
    audience: 'Media Buyers and Heads of Marketing',
    roles: ['MEDIA_BUYER', 'HEAD_OF_MARKETING'],
    keywords: ['funding', 'request funds', 'balance', 'mark received', 'dispute', 'send funds'],
    routes: ['/admin/marketing/funding'],
    parts: ['Ask for funds', 'The Head of Marketing sends them', 'Mark it received, or dispute it'],
  },
  {
    id: '29',
    desktop: { driveFileId: '1pPjMPv2XXfyJusovKg733caAgEjHORXy', seconds: 86 },
    mobile: { driveFileId: '1fw15I2-p6S94IFrYf1iISb3nLzYBfm-s', seconds: 28 },
    title: 'Leaderboard and team',
    series: 'Marketing',
    summary: 'Who brings in the most delivered money for each naira of ads.',
    audience: 'Heads of Marketing',
    roles: ['HEAD_OF_MARKETING', 'MEDIA_BUYER'],
    keywords: ['leaderboard', 'ranking', 'team analysis', 'roas', 'media buyers', 'unspent balance'],
    routes: ['/admin/marketing/leaderboard', '/admin/marketing/team'],
    parts: ['The leaderboard, ranked by true ROAS', 'Team Analysis: one row per media buyer'],
  },
  {
    id: '31',
    desktop: { driveFileId: '1bCHR0xUN_tr260KonZEQiyq3wCbfUfOV', seconds: 86 },
    mobile: { driveFileId: '1Cl3k8y8BlOu5v6Hb1lA9np53DhUErh3S', seconds: 28 },
    title: 'Products and stock levels',
    series: 'Stock',
    summary: 'How much you have, where it is, and what is already promised to orders.',
    audience: 'Stock Managers',
    roles: ['STOCK_MANAGER', 'HEAD_OF_LOGISTICS'],
    keywords: ['inventory', 'stock', 'reserved', 'available', 'low stock', 'warehouse', 'products', 'movements'],
    routes: ['/admin/inventory', '/admin/inventory/warehouses', '/admin/products'],
    parts: ['Inventory: stock, reserved and available', 'Warehouses and products'],
  },
  {
    id: '32',
    desktop: { driveFileId: '1jmMKVv_QtAIog2BUZf0_WuH0zjrZgG1_', seconds: 99 },
    mobile: { driveFileId: '1buakdSwmb3tQ_boXA5fH5HO3WBJCZsoB', seconds: 33 },
    title: 'Receiving a shipment',
    series: 'Stock',
    summary: 'Record what the supplier sent, count it, and post it into stock.',
    audience: 'Stock Managers',
    roles: ['STOCK_MANAGER'],
    keywords: ['shipment', 'receive', 'supplier', 'landing cost', 'factory cost', 'verify', 'fifo', 'batch'],
    routes: ['/admin/shipments', '/admin/shipments/receive'],
    parts: ['Record the shipment and its costs', 'Count it into stock'],
  },
  {
    id: '33',
    desktop: { driveFileId: '1uUW7w_yRJHEI1bbFpluXFa3tP5X3MUsS', seconds: 81 },
    mobile: { driveFileId: '1QXZ22zjGPebTj50_s2v09xjdnBYh-ULS', seconds: 24 },
    title: 'Transferring stock',
    series: 'Stock',
    summary: 'Move stock from the warehouse to a delivery partner, or between locations.',
    audience: 'Stock Managers and 3PL Managers',
    roles: ['STOCK_MANAGER', 'TPL_MANAGER', 'HEAD_OF_LOGISTICS'],
    keywords: ['transfer', 'stock transfer', 'move stock', 'send stock', 'record transfer'],
    routes: ['/admin/transfers', '/tpl/inventory'],
    parts: ['The Stock Manager sends stock', 'The delivery partner sees it arrive'],
  },
  {
    id: '34',
    desktop: { driveFileId: '1f5SDGhx8hFJhDvl-aBNcQ9L1Hac9QUHT', seconds: 103 },
    mobile: { driveFileId: '1zfkJoI9Z--2LrY9Jfq3XgZv0yniGDBB7', seconds: 39 },
    title: 'Sending an order for delivery',
    series: 'Logistics',
    summary: 'Assign a confirmed order to a delivery partner, then mark it delivered.',
    audience: 'Closers, Heads of CS and Heads of Logistics',
    roles: ['CS_CLOSER', 'HEAD_OF_CS', 'HEAD_OF_LOGISTICS'],
    keywords: ['assign for delivery', 'delivery', 'mark delivered', 'logistics location', 'partner', 'reassign', 'overdue'],
    routes: ['/admin/logistics/orders'],
    parts: ['Assign for delivery', 'Mark it delivered', 'Track every delivery'],
  },
  {
    id: '35',
    desktop: { driveFileId: '1XqWzFEurUNNDnzT4Dv28b1BdM6ndEMcQ', seconds: 81 },
    mobile: { driveFileId: '1Zh7MXekMXfpVsZyTyZpIxvKen-kJYdU_', seconds: 25 },
    title: 'Logistics partners and their performance',
    series: 'Logistics',
    summary: 'Your delivery partners, the stock they hold, and how well they deliver and pay.',
    audience: 'Heads of Logistics',
    roles: ['HEAD_OF_LOGISTICS'],
    keywords: ['logistics companies', 'partners', '3pl', 'delivery rate', 'owing', 'stock status', 'balanced', 'logistics analysis'],
    routes: ['/admin/logistics/partners', '/admin/logistics/team'],
    parts: ['Your partners and their locations', 'How each partner performs'],
  },
  {
    id: '36',
    desktop: { driveFileId: '1tgBNdhq5KFsuS03v5Q-KMiykH95X6uwK', seconds: 45 },
    mobile: { driveFileId: '1KKnwjmBbkZWwal_RVUCE_oTsYYrs2-Is', seconds: 23 },
    title: 'The stock-out report',
    series: 'Logistics',
    summary: 'Every unit that left stock: sold or written off, and by whom.',
    audience: 'Heads of Logistics and Stock Managers',
    roles: ['HEAD_OF_LOGISTICS', 'STOCK_MANAGER'],
    keywords: ['stock out', 'sold', 'written off', 'write off', 'export transactions'],
    routes: ['/admin/inventory/stock-out'],
    parts: ['Units sold and written off, then each transaction'],
  },
  {
    id: '37',
    desktop: { driveFileId: '1cHRemDtqWNqbKaFzefcQpOPNR9wbgEf9', seconds: 121 },
    mobile: { driveFileId: '1QyWY7R13pu4xDwJW4X6BXVhgBmL3GE6h', seconds: 32 },
    title: '3PL portal: your orders',
    series: 'Logistics',
    summary: 'For delivery partners: dispatch, deliver, or record a return.',
    audience: '3PL Managers',
    roles: ['TPL_MANAGER'],
    keywords: ['3pl', 'dispatch', 'in transit', 'confirm departure', 'delivered', 'returned', 'partial delivery', 'restock', 'sellable', 'damaged'],
    routes: ['/tpl/orders', '/tpl/inventory'],
    parts: ['The orders at your hub', 'Dispatch it', 'Delivered, partial or returned', 'Check the return'],
  },
  {
    id: '38',
    desktop: { driveFileId: '1Dp0_CGgaXMlnk-HyFvvb4AidmN1oyOCe', seconds: 45 },
    mobile: { driveFileId: '1mSzISMStnIZ8j_CcJxqpl_l_RoSQCx0U', seconds: 33 },
    title: '3PL portal: remitting cash',
    series: 'Logistics',
    summary: 'For delivery partners: pay in the cash you collected, with the receipt.',
    audience: '3PL Managers',
    roles: ['TPL_MANAGER'],
    keywords: ['remit', 'remittance', 'cash', 'receipt', 'pay in', 'delivery remittance'],
    routes: ['/tpl/remit'],
    parts: ['Tick the orders, attach the receipt, submit'],
  },
  {
    id: '40',
    desktop: { driveFileId: '1qrvxYLa-gVv3WMiwjY9kFQz0jcsvgnlv', seconds: 106 },
    mobile: { driveFileId: '1hymWMoZzQI2f1rGPf-emR_WEs07nD2V4', seconds: 27 },
    title: 'Finance overview and true profit',
    series: 'Finance',
    summary: 'What the business really made, and where the cash is.',
    audience: 'Finance',
    roles: ['FINANCE_OFFICER', 'SUPER_ADMIN'],
    keywords: ['true profit', 'profit', 'revenue', 'cogs', 'landed cost', 'net margin', 'costs', 'finance overview', 'awaiting', 'expected net'],
    routes: ['/admin/finance/overview'],
    parts: ['True profit: revenue minus every cost', 'Where the cash is: delivered, remitted, awaiting'],
  },
  {
    id: '41',
    desktop: { driveFileId: '1vUCyjBogAIxlLaEdgN1fwzns0WIKHGND', seconds: 96 },
    mobile: { driveFileId: '1H7bHkDqnqe8pngBxrdibuPa73zDe0txt', seconds: 33 },
    title: 'Cash remittance',
    series: 'Finance',
    summary: 'Check the cash partners send in, and mark it received.',
    audience: 'Finance',
    roles: ['FINANCE_OFFICER'],
    keywords: ['remittance', 'cash remittance', 'mark received', 'received', 'dispute', 'not received', 'receipt', 'pending confirmation', 'awaiting remittance'],
    routes: ['/admin/finance/delivery-remittances'],
    parts: ['Check a partner’s remittance: receipt, orders, Received', 'Cash still owed'],
  },  {
    id: '42',
    desktop: { driveFileId: '1nedw5mtQV4jTdc_Mv4BINY-Z0xwLDK7a', seconds: 121 },
    mobile: { driveFileId: '1m4GOU4HaYDV6WPEQm-usZysoH7r335gx', seconds: 24 },
    title: 'Disbursements and marketing funding',
    series: 'Finance',
    summary: 'How ad money goes from Finance to marketing, and who holds what.',
    audience: 'Finance and Heads of Marketing',
    roles: ['FINANCE_OFFICER', 'HEAD_OF_MARKETING'],
    keywords: ['disbursement', 'funding', 'ad money', 'fund request', 'top up', 'wallet', 'balance', 'media buyer funds', 'confirm received'],
    routes: ['/admin/finance/disbursements', '/admin/marketing/funding'],
    parts: ['Ask Finance for funds', 'Send the money', 'Confirm it arrived', 'Who holds what'],
  },
  {
    id: '43',
    desktop: { driveFileId: '1TWR4TlVLTNJzqow0PAafOr3J9OGdtD_0', seconds: 72 },
    mobile: { driveFileId: '19-cl_qXANce_EXBBYC9x0LFBSHCwpYCl', seconds: 24 },
    title: 'Expenses',
    series: 'Finance',
    summary: 'Claim a business expense with its receipt; Finance approves and posts it.',
    audience: 'Heads of department and Finance',
    roles: ['FINANCE_OFFICER', 'HEAD_OF_CS', 'HEAD_OF_MARKETING', 'HEAD_OF_LOGISTICS', 'HR_MANAGER'],
    keywords: ['expense', 'claim', 'receipt', 'reimburse', 'approve expense', 'post', 'spend'],
    routes: ['/admin/accounting/expenses'],
    parts: ['Submit an expense', 'Approve and post it'],
  },
  {
    id: '44',
    desktop: { driveFileId: '1tHzc5WecC0A4EuVsaZ457-NmPgLtbw6Z', seconds: 82 },
    mobile: { driveFileId: '1Un5w-3iJ0HmxekjQn6fA0sdsVBPr4-io', seconds: 24 },
    title: 'Money in more than one currency',
    series: 'Finance',
    summary: 'Exchange rates, and how totals across countries are worked out.',
    audience: 'Admins and Finance',
    roles: ['FINANCE_OFFICER', 'SUPER_ADMIN', 'ADMIN'],
    keywords: ['currency', 'exchange rate', 'fx', 'naira', 'cedi', 'shilling', 'kwacha', 'countries', 'conversion'],
    routes: ['/admin/settings/currencies'],
    parts: ['Set an exchange rate', 'Totals across countries'],
  },
  {
    id: '45',
    desktop: { driveFileId: '16izwHZBV5Z6AxoOibKqqU_vcwkB_LNSe', seconds: 110 },
    mobile: { driveFileId: '1MgMKHK6aGF_Aqu9uMuNnmergtjhvtlyx', seconds: 24 },
    title: 'Chart of accounts and opening balances',
    series: 'Finance',
    summary: 'The accounts the books use, and where they start.',
    audience: 'Finance and accountants',
    roles: ['FINANCE_OFFICER'],
    keywords: ['chart of accounts', 'accounts', 'opening balance', 'account mapping', 'ledger accounts', 'cutover'],
    routes: ['/admin/accounting/accounts', '/admin/accounting/opening-balances', '/admin/accounting/account-config'],
    parts: ['The chart of accounts', 'Opening balances'],
  },
  {
    id: '46',
    desktop: { driveFileId: '1-N-EdTUaaB6VnJvOkU0zM7M_lDCiK5OU', seconds: 94 },
    mobile: { driveFileId: '1UksEDKsIf4q3W1E5n1bt_teTc2UcKG2H', seconds: 24 },
    title: 'Journal entries and the general ledger',
    series: 'Finance',
    summary: 'Post a manual entry, and read every line in the books.',
    audience: 'Finance and accountants',
    roles: ['FINANCE_OFFICER'],
    keywords: ['journal', 'journal entry', 'general ledger', 'gl', 'debit', 'credit', 'manual entry', 'reverse'],
    routes: ['/admin/accounting/journal-entries', '/admin/accounting/journal-entries/', '/admin/accounting/general-ledger'],
    parts: ['Post a manual entry', 'Entries and the ledger'],
  },
  {
    id: '47',
    desktop: { driveFileId: '1SJxBedo02FGA9FhACHWXMDnpkLm8vfwI', seconds: 84 },
    mobile: { driveFileId: '1G_ZRC3kwyZ3pWnlUQ3uWza2xcOOIg3uq', seconds: 25 },
    title: 'Month-end reports',
    series: 'Finance',
    summary: 'Profit and loss, balance sheet, trial balance and cash flow.',
    audience: 'Finance, accountants and leadership',
    roles: ['FINANCE_OFFICER', 'SUPER_ADMIN'],
    keywords: ['profit and loss', 'p&l', 'balance sheet', 'trial balance', 'cash flow', 'month end', 'financial statements'],
    routes: ['/admin/accounting/profit-loss', '/admin/accounting/balance-sheet', '/admin/accounting/trial-balance', '/admin/accounting/cash-flow'],
    parts: ['Profit and the balance sheet', 'Check the books balance'],
  },
  {
    id: '48',
    desktop: { driveFileId: '1CQ0dWynlSxBcpNfICZ8GL1n1Y4n9dehC', seconds: 137 },
    mobile: { driveFileId: '1-QkotlooB4vij1JGn_VgbUGuayquPYzg', seconds: 23 },
    title: 'Bank reconciliation',
    series: 'Finance',
    summary: 'Tick the bank statement off against the books.',
    audience: 'Finance and accountants',
    roles: ['FINANCE_OFFICER'],
    keywords: ['bank reconciliation', 'reconcile', 'bank statement', 'match', 'auto-match', 'difference', 'bank charges'],
    routes: ['/admin/accounting/bank-reconciliation'],
    parts: ['Match the statement', 'Clear the difference'],
  },
  {
    id: '49',
    desktop: { driveFileId: '1xcZO9njTB4h_Isjo5WKiuJMtjL6w43Ln', seconds: 43 },
    mobile: { driveFileId: '111rcPZUmTK07gGohQxTYUMHbyPOZZpr5', seconds: 24 },
    title: 'Aging: who owes what',
    series: 'Finance',
    summary: 'Money owed to you and by you, and for how long.',
    audience: 'Finance and accountants',
    roles: ['FINANCE_OFFICER'],
    keywords: ['aging', 'receivables', 'payables', 'owed', 'debtors', 'creditors', 'overdue'],
    routes: ['/admin/accounting/aging'],
    parts: ['Who owes what'],
  },
  {
    id: '50',
    desktop: { driveFileId: '1v58beH6vCXwJ5OBbgyIfUFrMtIIsiloU', seconds: 48 },
    mobile: { driveFileId: '1gFYNG1K6sbOAvCncyX-42JvO87apIMfB', seconds: 24 },
    title: 'Tax: the VAT return',
    series: 'Finance',
    summary: 'VAT collected on sales, ready for filing.',
    audience: 'Finance and accountants',
    roles: ['FINANCE_OFFICER'],
    keywords: ['vat', 'tax', 'tax return', 'filing', 'output vat', 'firs'],
    routes: ['/admin/accounting/tax-returns'],
    parts: ['The month’s VAT'],
  },
  {
    id: '51',
    desktop: { driveFileId: '1HbSWl5hR57faVXjXmc_S1xPNh1aQ3fli', seconds: 103 },
    mobile: { driveFileId: '10yqbALZ9IydaJGdUnCIbL0Wm-upc0p3v', seconds: 22 },
    title: 'Adding staff',
    series: 'HR',
    summary: 'One person at a time, or a whole spreadsheet.',
    audience: 'HR and admins',
    roles: ['HR_MANAGER', 'SUPER_ADMIN', 'ADMIN', 'BRANCH_ADMIN'],
    keywords: ['add user', 'new staff', 'invite', 'import users', 'spreadsheet', 'csv', 'role', 'new employee'],
    routes: ['/hr/users', '/hr/users/new', '/hr/users/import'],
    parts: ['Add one person', 'Import a spreadsheet'],
  },
  {
    id: '52',
    desktop: { driveFileId: '1Tk4pmQsQwPU9f1EE6cyC2KlINiwttfmK', seconds: 100 },
    mobile: { driveFileId: '13cngy9jG8jZzNGuG3QITQTzqmgcipemy', seconds: 24 },
    title: 'Staff onboarding documents',
    series: 'HR',
    summary: 'New staff send their details; HR checks and approves.',
    audience: 'All new staff, and HR',
    roles: [],
    keywords: ['onboarding', 'documents', 'id card', 'guarantor', 'bank details', 'next of kin', 'approve documents'],
    routes: ['/admin/onboarding', '/hr/staff-onboarding-documents'],
    parts: ['Send your details', 'Check and approve'],
  },
  {
    id: '53',
    desktop: { driveFileId: '1jqrusYw3pUylzrrOjj8NBqXPhaQAA04Y', seconds: 98 },
    mobile: { driveFileId: '1oUvisaZsmjSqOYh7YauVuV0SrtLMUEeO', seconds: 22 },
    title: 'Attendance setup and reports',
    series: 'HR',
    summary: 'Set the rules, mark the day, read the report.',
    audience: 'HR, Branch Admins and team heads',
    roles: ['HR_MANAGER', 'BRANCH_ADMIN', 'HEAD_OF_CS', 'HEAD_OF_MARKETING', 'HEAD_OF_LOGISTICS'],
    keywords: ['attendance', 'clock in', 'late', 'absent', 'present', 'attendance report', 'resumption time'],
    routes: ['/hr/attendance', '/hr/attendance/report'],
    parts: ['The rules', 'Mark the day', 'The report'],
  },
  {
    id: '54',
    desktop: { driveFileId: '15xSng1XWtJF5h51vJHnqtiwJsDw_MnYu', seconds: 144 },
    mobile: { driveFileId: '1lQag6VvzET1C1rPQSRinaxiAmOnmjQVz', seconds: 21 },
    title: 'Payroll setup',
    series: 'HR',
    summary: 'Pay roles, bonuses and tax bands, set once.',
    audience: 'HR and Finance',
    roles: ['HR_MANAGER', 'FINANCE_OFFICER'],
    keywords: ['payroll setup', 'pay role', 'salary', 'bonus', 'tax band', 'paye', 'commission', 'deduction'],
    routes: ['/hr/payroll/config/'],
    parts: ['A pay role', 'Tax bands', 'Assign the pay role'],
  },
  {
    id: '55',
    desktop: { driveFileId: '1LPQhiVLnZ8LWgQPzir3zPJ_sZ5694t63', seconds: 154 },
    mobile: { driveFileId: '1B7MKhHEHR-JG4P1Y4XPqNI4jdsecA-kv', seconds: 23 },
    title: 'Running payroll',
    series: 'HR',
    summary: 'Generate, check, approve, pay.',
    audience: 'HR, department heads and Finance',
    roles: ['HR_MANAGER', 'FINANCE_OFFICER', 'HEAD_OF_CS', 'HEAD_OF_MARKETING', 'HEAD_OF_LOGISTICS'],
    keywords: ['payroll', 'run payroll', 'salary', 'payslip', 'pay staff', 'batch', 'approve payroll', 'mark paid'],
    routes: ['/hr/payroll', '/hr/payroll/generate', '/hr/payroll/payslips'],
    parts: ['Generate', 'Check and submit', 'Approve', 'Pay', 'Payslips'],
  },
  {
    id: '56',
    desktop: { driveFileId: '1qR_T9fvVUz0b45Et9anqo_d7KPTO55ed', seconds: 83 },
    mobile: { driveFileId: '1bfxCPo3gc_M4qvOVFEqeoGnJ34rHnXWW', seconds: 22 },
    title: 'Contractors',
    series: 'HR',
    summary: 'Suppliers paid a monthly fee, through payroll.',
    audience: 'HR and Finance',
    roles: ['HR_MANAGER', 'FINANCE_OFFICER'],
    keywords: ['contractor', 'supplier', 'vendor', 'monthly fee', 'cleaning', 'security', 'pay contractor'],
    routes: ['/hr/payroll/contractors'],
    parts: ['Add a contractor', 'Pay contractors'],
  },
  {
    id: '57',
    desktop: { driveFileId: '1h4dLF4f3Rl_Bmmm3CIl2mk_29_uYnyoe', seconds: 203 },
    mobile: { driveFileId: '1xZ0ZGDzDoeGtZsAWmEZtJXdeHfKEQlsM', seconds: 26 },
    title: 'The 10-minute app tour',
    series: 'Admin',
    summary: 'One order from the ad to the cash, and every team that touches it.',
    audience: 'Leadership and new managers',
    roles: [],
    keywords: ['tour', 'overview', 'introduction', 'how it works', 'order journey', 'start here'],
    routes: [],
    parts: ['Marketing brings the order', 'CS confirms it', 'Logistics delivers it', 'Finance gets the cash', 'What the CEO sees'],
  },
  {
    id: '58',
    desktop: { driveFileId: '16crXEhc_2WSGeW8grpdT8ID1VSylRhhQ', seconds: 167 },
    mobile: { driveFileId: '1G3tKPN3K_8baQuvyQT6vi-KmEt-fzGWO', seconds: 27 },
    title: 'Reading the CEO dashboard',
    series: 'Admin',
    summary: 'What each strip counts, and how to compare two months.',
    audience: 'CEO and leadership',
    roles: ['SUPER_ADMIN', 'ADMIN', 'SUPPORT'],
    keywords: ['ceo dashboard', 'dashboard', 'total orders', 'funnel', 'roas', 'cpa', 'compare', 'delivered revenue', 'strips'],
    routes: [], // /admin is each role's own dashboard: claimed by videos 09 and 22
    parts: ['The top line', 'The order strips', 'The money', 'Compare two months'],
  },
  {
    id: '59',
    desktop: { driveFileId: '1MnElpkherJmp3zqwEvjZPkbJxWxaK--5', seconds: 125 },
    mobile: { driveFileId: '1LOTitMSeV1YtN3Gr832rI1OTzT69R9MQ', seconds: 21 },
    title: 'Reports and exports',
    series: 'Admin',
    summary: 'Any number, for any period, as a spreadsheet.',
    audience: 'Leadership and admins',
    roles: ['SUPER_ADMIN', 'ADMIN', 'HEAD_OF_CS', 'HEAD_OF_MARKETING', 'FINANCE_OFFICER'],
    keywords: ['report', 'export', 'download', 'csv', 'excel', 'spreadsheet', 'revenue by source'],
    routes: ['/admin/reports', '/admin/data/export'],
    parts: ['Reports', 'Export any list', 'Revenue by source'],
  },
  {
    id: '60',
    desktop: { driveFileId: '1CoMehrzsEv4-Kv1uKDeSGcPPwpoJY4jc', seconds: 99 },
    mobile: { driveFileId: '1XmSV978MAonBCfXr3U9FXwrM1hcCMfWT', seconds: 17 },
    title: 'Importing data',
    series: 'Admin',
    summary: 'Orders and products from a spreadsheet.',
    audience: 'Admins',
    roles: ['SUPER_ADMIN', 'ADMIN'],
    keywords: ['import', 'upload', 'csv', 'spreadsheet', 'import orders', 'import products', 'template'],
    routes: ['/admin/data/import', '/admin/data/import/', '/admin/products/import'],
    parts: ['Import orders', 'Import products'],
  },
  {
    id: '61',
    desktop: { driveFileId: '17Yzc_ixt8e4LMIr8huHI3C_o8ELvAIRh', seconds: 104 },
    mobile: { driveFileId: '1h75BdoZ5i8sJjlra6efwqAnPmvBcBeiI', seconds: 24 },
    title: 'Companies, branches and countries',
    series: 'Admin',
    summary: 'How the business is set up, and how money from other countries is counted.',
    audience: 'Admins',
    roles: ['SUPER_ADMIN', 'ADMIN'],
    keywords: ['company', 'branch', 'country', 'branch group', 'currency', 'exchange rate', 'ghana', 'kenya', 'zambia'],
    routes: ['/admin/branches', '/admin/settings/branch-groups'],
    parts: ['Companies', 'Branches', 'Countries and currencies'],
  },
  {
    id: '62',
    desktop: { driveFileId: '184LM9Y-b2vI4ZyAEaj7Q581lWElCVIH0', seconds: 113 },
    mobile: { driveFileId: '17UROrfgS6cxB33Pijwtd0QBICHRplEph', seconds: 22 },
    title: 'Order routing rules',
    series: 'Admin',
    summary: 'Which team gets which orders, automatically.',
    audience: 'Admins and Head of CS',
    roles: ['SUPER_ADMIN', 'ADMIN', 'HEAD_OF_CS'],
    keywords: ['routing', 'auto assign', 'round robin', 'cart routing', 'follow-up', 'sales routing', 'which branch'],
    routes: ['/admin/settings/cs-order-routing', '/admin/settings/cart-order-routing', '/admin/settings/follow-up-config'],
    parts: ['Sales routing', 'Cart order routing', 'Follow-up orders'],
  },
  {
    id: '63',
    desktop: { driveFileId: '1NsPXTTifcV-oJAza-R-o9vfGPgvS8jc6', seconds: 94 },
    mobile: { driveFileId: '1NHHPqLuAKIzLh8ycmlLJglHzeCtly7bV', seconds: 23 },
    title: 'Duplicate rules',
    series: 'Admin',
    summary: 'How repeat orders from the same customer are handled.',
    audience: 'Admins',
    roles: ['SUPER_ADMIN', 'ADMIN'],
    keywords: ['duplicate', 'repeat order', 'same customer', 'duplicate rules', 'double order'],
    routes: ['/admin/settings/duplicate-rules'],
    parts: ['The rules', 'Turning a rule on'],
  },
  {
    id: '64',
    desktop: { driveFileId: '1eIkuzj3SefC6C_Y5DczYKvyFHhZIirMI', seconds: 80 },
    mobile: { driveFileId: '1_zLMfPLplf-15rPBGky7CKai60ca86DL', seconds: 22 },
    title: 'Roles and permissions',
    series: 'Admin',
    summary: 'What each role can see and do.',
    audience: 'Admins',
    roles: ['SUPER_ADMIN', 'ADMIN'],
    keywords: ['role', 'permission', 'access', 'role template', 'grant', 'who can see'],
    routes: ['/admin/settings/role-templates'],
    parts: ['Role templates', 'A custom template'],
  },
  {
    id: '65',
    desktop: { driveFileId: '1VnV_7cR0Wj7YBkMIcsBAD0Gg2cFf1xTF', seconds: 73 },
    mobile: { driveFileId: '1zimamGcwzVf3uOApXxmfOgoZJ3lG5H4O', seconds: 22 },
    title: 'Audit log',
    series: 'Admin',
    summary: 'Who did what, and when.',
    audience: 'Admins and auditors',
    roles: ['SUPER_ADMIN', 'ADMIN'],
    keywords: ['audit', 'audit trail', 'history', 'who changed', 'log', 'activity'],
    routes: ['/admin/analytics/audit'],
    parts: ['The Audit Trail', 'Find a change'],
  },
  {
    id: '66',
    desktop: { driveFileId: '1yB5bAZSHkIuqbicYm7I69GVzhAvYpIJH', seconds: 115 },
    mobile: { driveFileId: '1hXzCywpij2Ug_HlIXxexq8Gj63RBBCwM', seconds: 22 },
    title: 'Notifications and broadcasts',
    series: 'Admin',
    summary: 'Messages to staff phones, by hand or on a schedule.',
    audience: 'Admins',
    roles: ['SUPER_ADMIN', 'ADMIN'],
    keywords: ['push', 'broadcast', 'announcement', 'reminder', 'automation', 'schedule', 'delivery log'],
    routes: [], // /admin/notifications is everyone's own feed: video 02
    parts: ['Broadcast', 'Automations', 'Delivery log'],
  },
];

/** The shared Drive folder holding every video (set once the folder exists). */
export const TUTORIALS_DRIVE_FOLDER_URL: string | null = 'https://drive.google.com/drive/folders/12OIXoC8p49c3ZqYa1Rag1aEIJK0cv11t';

export function isPublished(t: Tutorial): boolean {
  return !!(t.desktop?.driveFileId || t.mobile?.driveFileId);
}

export function driveEmbedUrl(fileId: string): string {
  return `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/preview`;
}

export function driveViewUrl(fileId: string): string {
  return `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view`;
}

export function formatLength(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)} s`;
  return `${Math.round(seconds / 60)} min`;
}

// ── Search ─────────────────────────────────────────────────────────────────

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'at', 'can', 'do', 'does', 'for', 'from', 'how', 'i', 'in', 'is', 'it', 'me',
  'my', 'of', 'on', 'or', 'the', 'to', 'video', 'videos', 'what', 'when', 'where', 'who', 'why', 'with',
  'work', 'works', 'working', 'you', 'your', 'tutorial', 'tutorials', 'show', 'about',
]);

/** Lower-case word stems: "permissions" and "permission" match, "approving" and "approve" match. */
function stem(word: string): string {
  let w = word.toLowerCase();
  for (const suffix of ['ing', 'ed', 'es', 's']) {
    if (w.length > suffix.length + 3 && w.endsWith(suffix)) {
      w = w.slice(0, -suffix.length);
      break;
    }
  }
  return w.replace(/e$/, '');
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9₦]+/)
    .filter(Boolean);
}

export function queryTerms(query: string): string[] {
  return [...new Set(words(query).filter((w) => !STOP_WORDS.has(w)).map(stem))];
}

/**
 * Score a tutorial against a query. Title and keywords weigh most; a whole keyword
 * phrase in the query ("clock in") counts on its own.
 */
export function scoreTutorial(t: Tutorial, query: string): number {
  const terms = queryTerms(query);
  const q = query.toLowerCase();
  if (terms.length === 0) return 0;
  const fields: Array<[string[], number]> = [
    [words(t.title).map(stem), 5],
    [t.keywords.flatMap(words).map(stem), 4],
    [words(t.summary).map(stem), 2],
    [t.parts.flatMap(words).map(stem), 2],
    [words(t.series).map(stem), 1],
  ];
  let score = 0;
  let matched = 0;
  for (const term of terms) {
    let best = 0;
    for (const [fieldWords, weight] of fields) {
      if (fieldWords.includes(term)) best = Math.max(best, weight);
      else if (term.length >= 4 && fieldWords.some((w) => w.startsWith(term))) best = Math.max(best, weight / 2);
    }
    if (best > 0) matched++;
    score += best;
  }
  for (const phrase of t.keywords) {
    if (phrase.includes(' ') && q.includes(phrase)) score += 6;
  }
  // Every term found beats some terms found.
  if (matched === terms.length) score *= 1.5;
  return score;
}

export function searchTutorials(query: string, list: Tutorial[] = TUTORIALS): Tutorial[] {
  return list
    .map((t) => ({ t, score: scoreTutorial(t, query) }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || a.t.id.localeCompare(b.t.id))
    .map((r) => r.t);
}

// ── Suggestions ────────────────────────────────────────────────────────────

function routeMatchLength(route: string, pathname: string): number {
  if (route.endsWith('/')) return pathname.startsWith(route) ? route.length : 0;
  return pathname === route || pathname === `${route}/` ? route.length + 1 : 0;
}

/** The published tutorial that best explains this page (most specific route wins). */
export function tutorialForPath(pathname: string, list: Tutorial[] = TUTORIALS): Tutorial | null {
  let best: Tutorial | null = null;
  let bestLen = 0;
  for (const t of list) {
    if (!isPublished(t)) continue;
    for (const r of t.routes) {
      const len = routeMatchLength(r, pathname);
      if (len > bestLen) {
        best = t;
        bestLen = len;
      }
    }
  }
  return best;
}

/** Videos to suggest to a role: ones made for the role first, unwatched before watched. */
export function suggestedFor(
  role: string | null | undefined,
  watched: ReadonlySet<string>,
  list: Tutorial[] = TUTORIALS,
  limit = 3,
): Tutorial[] {
  const rank = (t: Tutorial) =>
    (watched.has(t.id) ? 10 : 0) + (role && t.roles.includes(role) ? 0 : t.roles.length === 0 ? 1 : 5);
  return list
    .filter(isPublished)
    .filter((t) => t.roles.length === 0 || (role != null && t.roles.includes(role)))
    .sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id))
    .slice(0, limit);
}
