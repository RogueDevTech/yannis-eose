/**
 * Demo-video dataset: MOCK data shaped like prod (Dec 2026 structure export), so staff
 * recognise their companies, branches, countries, products, offers and delivery partners.
 *
 * Real: company / branch / country names, product names, offer labels and prices,
 *       delivery partner names (business names). These are not personal data.
 * Fake: every person (staff and customers), every phone number, every order.
 *
 * Only for the LOCAL demo database. Refuses to run against anything that is not localhost.
 *
 * Usage (from packages/shared):
 *   DATABASE_URL=postgres://<you>@localhost:5432/yannis_demo npx tsx src/db/seed-demo-videos.ts
 * All demo logins use the password Demo2026!
 */
import postgres from 'postgres';
import { createHash } from 'crypto';
import * as bcrypt from 'bcrypt';
import { uuidv7 } from 'uuidv7';
import { normalizePhoneForHash } from '../currency/african-countries';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
if (!/@(localhost|127\.0\.0\.1)(:\d+)?\/yannis_demo\b/.test(DATABASE_URL)) {
  console.error('Refusing: this seed only runs against the local yannis_demo database.');
  process.exit(1);
}
const sql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
const PASSWORD = 'Demo2026!';
const ORDERS = 2000; // ~1/5 of a prod month

// ── Deterministic randomness ──
let _seed = 20261207;
const rand = () => { _seed = (_seed * 1103515245 + 12345) & 0x7fffffff; return _seed / 0x7fffffff; };
const pick = <T,>(a: readonly T[]): T => a[Math.floor(rand() * a.length)]!;
const randInt = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
function weighted<T>(pairs: ReadonlyArray<readonly [T, number]>): T {
  let r = rand() * pairs.reduce((s, [, w]) => s + w, 0);
  for (const [v, w] of pairs) if ((r -= w) <= 0) return v;
  return pairs[0]![0];
}
const hashPhone = (p: string) => createHash('sha256').update(`yannis:phone:${normalizePhoneForHash(p)}`).digest('hex');

// ── Companies (prod) ──
const YNS = { name: 'Yannis Marketing', prefix: 'YNS' };
const B21 = { name: '2B21', prefix: '2B21', id: '0193a000-0000-7000-8000-000000002b21' };

// ── Branches (prod names and codes) ──
type Br = { key: string; name: string; code: string; co: 'YNS' | 'B21'; id?: string };
const BRANCHES: Br[] = [
  { key: 'lagos', name: 'Lagos Branch', code: 'LAGOS', co: 'YNS', id: '00000000-0000-0000-0000-000000000001' },
  { key: 'ibadan', name: 'Ibadan Branch', code: 'IBADAN', co: 'YNS' },
  { key: 'ife', name: 'Ile-Ife Branch', code: 'IFE', co: 'YNS' },
  { key: 'remote', name: 'Remote Branch', code: 'REMOTE', co: 'YNS' },
  { key: 'ghana', name: 'Ghana', code: 'GHA', co: 'YNS' },
  { key: 'kenya', name: 'Kenya', code: 'KENYA', co: 'YNS' },
  { key: 'tanzania', name: 'Tanzania', code: 'TANZANIA', co: 'YNS' },
  { key: 'zambia', name: 'Zambia', code: 'ZAMBIA', co: 'YNS' },
  { key: 'nigz', name: 'Nigeria Zarvon', code: 'NIG-ZARVON', co: 'B21' },
  { key: 'ghz', name: 'Ghana Zarvon', code: 'GH-ZARVON', co: 'B21' },
  { key: 'kez', name: 'Kenya Zarvon', code: 'KEN-ZARVON', co: 'B21' },
  { key: 'tzz', name: 'Tanzania Zarvon', code: 'TZN-ZARVON', co: 'B21' },
  { key: 'zmz', name: 'Zambia Zarvon', code: 'ZMB-ZARVON', co: 'B21' },
];
const CURRENCIES = [
  { code: 'NGN', symbol: '₦', country: 'Nigeria', isDefault: true },
  { code: 'GHS', symbol: 'GH₵', country: 'Ghana', isDefault: false },
  { code: 'KES', symbol: 'KSh', country: 'Kenya', isDefault: false },
  { code: 'TZS', symbol: 'TSh', country: 'Tanzania', isDefault: false },
  { code: 'ZMW', symbol: 'ZK', country: 'Zambia', isDefault: false },
];

// ── Products and offers (prod names, labels, prices) ──
type Offer = { label: string; qty: number; ngn: number; local?: Record<string, number> };
type Prod = { name: string; cat: string; price: number; co: 'YNS' | 'B21'; offerGroup?: string; offers?: Offer[]; id?: string };
const L3 = (g: number, k: number, t: number, z: number) => ({ GHS: g, KES: k, TZS: t, ZMW: z });
const bottles = (p1: number, p2: number, p4: number, p8: number): Offer[] => [
  { label: 'BUY 1 BOTTLE + FREE DELIVERY', qty: 1, ngn: p1 },
  { label: 'BUY 2 BOTTLES + GET 1 FREE', qty: 3, ngn: p2 },
  { label: 'BUY 4 BOTTLES + GET 2 FREE', qty: 6, ngn: p4 },
  { label: 'BUY 8 BOTTLES + GET 4 FREE', qty: 12, ngn: p8 },
];
const PRODUCTS: Prod[] = [
  { name: 'DIABAL', cat: 'Life Wellness', price: 29000, co: 'YNS', offerGroup: 'DIABAL OFFER', offers: [
    { label: 'BUY 1 GET 1 FREE', qty: 2, ngn: 58000, local: L3(650, 7500, 150000, 1200) },
    { label: 'BUY 4 GET 2 FREE', qty: 6, ngn: 120000, local: L3(1500, 18000, 350000, 2400) },
    { label: 'BUY 8 GET 4 FREE', qty: 12, ngn: 235000, local: L3(2800, 30000, 650000, 4500) },
  ] },
  { name: 'BRAHMI SHAKTI', cat: 'Janis Nutraceuticals', price: 60000, co: 'YNS', offerGroup: 'BRAHMI SHAKTI', offers: [
    { label: 'BUY 1 BOTTLE + FREE DELIVERY', qty: 1, ngn: 60000, local: L3(650, 7500, 150000, 1200) },
    { label: 'BUY 2 BOTTLES + GET 1 FREE', qty: 3, ngn: 120000, local: L3(1500, 18000, 350000, 2400) },
    { label: 'BUY 4 BOTTLES + GET 2 FREE', qty: 6, ngn: 240000, local: L3(2800, 29500, 650000, 4800) },
    { label: 'BUY 8 BOTTLES + GET 4 FREE', qty: 12, ngn: 349500, local: L3(5000, 49500, 1200000, 9000) },
  ] },
  { name: 'HYPERTEN TEA', cat: 'Life Wellness', price: 29000, co: 'YNS', offerGroup: 'HYPERTEN TEA', offers: [
    { label: 'BUY 1 GET 1 FREE', qty: 2, ngn: 58000 }, { label: 'BUY 4 GET 2', qty: 6, ngn: 120000 }, { label: 'BUY 9 GET 3', qty: 12, ngn: 235000 },
  ] },
  { name: 'LITOX', cat: 'Life Wellness', price: 29000, co: 'YNS', offerGroup: 'LITOX', offers: [
    { label: 'BUY 1 GET 1 FREE', qty: 2, ngn: 58000 }, { label: 'BUY 4 GET 2', qty: 6, ngn: 120000 }, { label: 'BUY 9 GET 3 FREE', qty: 12, ngn: 235000 },
  ] },
  { name: 'UNIQ', cat: 'Life Wellness', price: 29000, co: 'YNS', offerGroup: 'UNIQ', offers: [
    { label: 'BUY 1 GET 1 FREE', qty: 2, ngn: 58000 }, { label: 'BUY 4 GET 2 FREE', qty: 6, ngn: 120000 }, { label: 'BUY 9 GET 3 FREE', qty: 12, ngn: 235000 },
  ] },
  { name: 'MADHUHARA', cat: 'Janis Nutraceuticals', price: 60000, co: 'YNS', offerGroup: 'Madhuhara', offers: bottles(60000, 120000, 240000, 375000) },
  { name: 'LIV T-550', cat: 'Janis Nutraceuticals', price: 59500, co: 'YNS', offerGroup: 'LIV T-550', offers: bottles(59500, 119500, 239500, 349500) },
  { name: 'BCG-35', cat: 'Janis Nutraceuticals', price: 60000, co: 'YNS', offerGroup: 'BCG-35', offers: bottles(60000, 120000, 240000, 375000) },
  { name: 'YASTIMADHU', cat: 'Janis Nutraceuticals', price: 59500, co: 'YNS', offerGroup: 'YASTIMADHU OFFER', offers: bottles(59500, 119500, 239500, 349500) },
  { name: 'ARJUNA AND LASUNA', cat: 'Janis Nutraceuticals', price: 60000, co: 'YNS', offerGroup: 'ARJUNA AND LASUNA', offers: [
    { label: 'BUY 1 PAIR + FREE DELIVERY', qty: 1, ngn: 60000 }, { label: 'BUY 2 PAIRS + GET 1 PAIR FREE', qty: 3, ngn: 135000 },
    { label: 'BUY 4 PAIRS + GET 2 PAIRS FREE', qty: 6, ngn: 270000 }, { label: 'BUY 8 PAIRS + GET 4 PAIRS FREE', qty: 12, ngn: 390000 },
  ] },
  ...(['C-95', 'D-35', 'NBP-97', 'NBS-23'] as const).map((n): Prod => ({ name: n, cat: 'Janis Nutraceuticals', price: 60000, co: 'YNS', offerGroup: n, offers: [
    { label: 'BUY 1', qty: 1, ngn: 60000 }, { label: 'BUY 2 GET 1 FREE', qty: 3, ngn: 120000 },
    { label: 'BUY 4 GET 2 FREE', qty: 6, ngn: 240000 }, { label: 'BUY 8 GET 4 FREE', qty: 12, ngn: 375000 },
  ] })),
  ...(['ARJUNA', 'BONIAC', 'BOSCURE', 'LASUNA'] as const).map((n): Prod => ({ name: n, cat: 'Janis Nutraceuticals', price: 30000, co: 'YNS' })),
  { name: 'ASHWAGANDHA', cat: 'Janis Nutraceuticals', price: 35000, co: 'YNS' },
  { name: 'BOSCURE AND BONIAC', cat: 'Janis Nutraceuticals', price: 60000, co: 'YNS' },
  { name: 'Janis Flusher', cat: 'Life Wellness', price: 25000, co: 'YNS', offerGroup: 'Buy one pack', offers: [{ label: 'Buy 1 pack', qty: 1, ngn: 25000 }] },
  { name: 'Zarvon Elixir', cat: 'Zarvon', price: 100000, co: 'B21', offerGroup: 'Zarvon Elixir', offers: [
    { label: '1 Bottle', qty: 1, ngn: 100000, local: L3(1000, 12000, 240000, 1800) },
    { label: '2 Bottles', qty: 2, ngn: 180000, local: L3(1800, 20000, 400000, 3200) },
    { label: '3 Bottles', qty: 3, ngn: 250000, local: L3(2600, 30000, 600000, 4500) },
  ] },
];
const CATEGORY_CO: Record<string, 'YNS' | 'B21'> = { 'Janis Nutraceuticals': 'YNS', 'Life Wellness': 'YNS', Zarvon: 'B21' };

// ── Delivery partners (prod business names; a representative subset) ──
type Partner = { name: string; co: 'YNS' | 'B21'; cur: string; kind?: 'WAREHOUSE'; locs: string[]; branch?: string };
const PARTNERS: Partner[] = [
  { name: 'Our warehouses', co: 'YNS', cur: 'NGN', kind: 'WAREHOUSE', locs: ['Lagos Main Warehouse', 'Abuja Mega Agent'], branch: 'lagos' },
  { name: 'Our warehouses', co: 'YNS', cur: 'GHS', kind: 'WAREHOUSE', locs: ['Ghana Warehouse'], branch: 'ghana' },
  { name: 'Fomax logistics', co: 'YNS', cur: 'NGN', locs: ['Lagos'], branch: 'lagos' },
  { name: 'YANNIS EXPRESS DELIVERY', co: 'YNS', cur: 'NGN', locs: ['LAGOS'], branch: 'lagos' },
  { name: 'Oredola', co: 'YNS', cur: 'NGN', locs: ['Lagos - Lagos outskirt'], branch: 'lagos' },
  { name: 'Ajiboye', co: 'YNS', cur: 'NGN', locs: ['Ibadan/osun'], branch: 'ife' },
  { name: 'Dunamis', co: 'YNS', cur: 'NGN', locs: ['Ibadan'], branch: 'ife' },
  { name: 'EMPRESS LOGISTICS', co: 'YNS', cur: 'NGN', locs: ['OSUN ONDO EKITI'], branch: 'ife' },
  { name: 'Dare', co: 'YNS', cur: 'NGN', locs: ['Abuja & Nassarawa'], branch: 'ife' },
  { name: 'Babatunde', co: 'YNS', cur: 'NGN', locs: ['Portharcourt & Bayelsa'], branch: 'ife' },
  { name: 'Nomsky', co: 'YNS', cur: 'NGN', locs: ['Asaba,Delta'], branch: 'ife' },
  { name: 'Isaac', co: 'YNS', cur: 'NGN', locs: ['Jos'], branch: 'ife' },
  { name: 'SendMe', co: 'YNS', cur: 'NGN', locs: ['Abeokuta, Ogun State'], branch: 'ife' },
  { name: 'Sonichoice', co: 'YNS', cur: 'NGN', locs: ['Enugu'], branch: 'ife' },
  { name: 'Zetu Courier', co: 'YNS', cur: 'GHS', locs: ['Ghana'], branch: 'ghana' },
  { name: 'Timeswift Kenya', co: 'YNS', cur: 'KES', locs: ['Kenya'], branch: 'kenya' },
  { name: 'ZETU TANZANIA', co: 'YNS', cur: 'TZS', locs: ['TANZANIA'], branch: 'tanzania' },
  { name: 'HAPPINESS ZAMBIA', co: 'YNS', cur: 'ZMW', locs: ['ZAMBIA'], branch: 'zambia' },
  { name: 'Our warehouses', co: 'B21', cur: 'NGN', kind: 'WAREHOUSE', locs: ['Lagos Warehouse'], branch: 'nigz' },
  { name: 'ZARVON FOMAX LAGOS', co: 'B21', cur: 'NGN', locs: ['LAGOS'], branch: 'nigz' },
  { name: 'ZARVON DARE', co: 'B21', cur: 'NGN', locs: ['ABUJA'], branch: 'nigz' },
  { name: 'ZARVON BABATUNDE PH', co: 'B21', cur: 'NGN', locs: ['PORTHARCOURT'], branch: 'nigz' },
  { name: 'CITYSPRINT FULFILMENT CENTRE', co: 'B21', cur: 'KES', locs: ['KENYA'], branch: 'kez' },
  { name: 'Zetu Courier', co: 'B21', cur: 'TZS', locs: ['Tanzania'], branch: 'tzz' },
  { name: 'ZARVON HAPPINES ZAMBIA', co: 'B21', cur: 'ZMW', locs: ['Zambia'], branch: 'zmz' },
];

// ── Staff: fake people, prod-like team shape (scaled down) ──
const FIRST = ['Adaeze', 'Tolu', 'Kemi', 'Chinedu', 'Bisi', 'Ifeoma', 'Segun', 'Funke', 'Emeka', 'Yetunde', 'Ngozi', 'Ayo', 'Damilola', 'Uche', 'Halima', 'Sola', 'Tobi', 'Ese', 'Chioma', 'Femi', 'Lola', 'Ibrahim', 'Zainab', 'Gbenga', 'Nkechi', 'Kunle', 'Amina', 'Bola', 'Obinna', 'Simi'];
const LAST = ['Okafor', 'Adeyemi', 'Balogun', 'Eze', 'Ogunleye', 'Nwosu', 'Bello', 'Afolabi', 'Okonkwo', 'Adebayo', 'Ibe', 'Lawal', 'Oyelaran', 'Danjuma', 'Ajayi', 'Obi', 'Salami', 'Akande', 'Uzor', 'Fashola'];
type Staff = { name: string; email: string; role: string; branch: string; countries?: string[]; id?: string };
const STAFF: Staff[] = [];
let staffN = 0;
function addStaff(role: string, branch: string, count: number, prefix: string, countries?: string[]) {
  for (let i = 1; i <= count; i++) {
    staffN++;
    STAFF.push({ name: `${FIRST[(staffN * 7) % FIRST.length]} ${LAST[(staffN * 3) % LAST.length]}`, email: `${prefix}${count > 1 ? i : ''}@yannis.demo`, role, branch, countries });
  }
}
// The account the videos sign in with. Named people make the screens feel real.
STAFF.push({ name: 'Adaeze Okafor', email: 'closer.demo@yannis.demo', role: 'CS_CLOSER', branch: 'ife' });
STAFF.push({ name: 'Demo Admin', email: 'admin@demo.yannis', role: 'SUPER_ADMIN', branch: 'lagos' });
addStaff('ADMIN', 'lagos', 1, 'admin');
addStaff('BRANCH_ADMIN', 'lagos', 1, 'branchadmin.lagos');
addStaff('BRANCH_ADMIN', 'ife', 1, 'branchadmin.ife');
addStaff('BRANCH_ADMIN', 'ibadan', 1, 'branchadmin.ibadan');
addStaff('HEAD_OF_MARKETING', 'lagos', 1, 'hom.lagos');
addStaff('HEAD_OF_MARKETING', 'ibadan', 1, 'hom.ibadan');
addStaff('MEDIA_BUYER', 'lagos', 4, 'mb.lagos');
addStaff('MEDIA_BUYER', 'ibadan', 3, 'mb.ibadan');
addStaff('MEDIA_BUYER', 'remote', 4, 'mb.remote');
addStaff('HEAD_OF_CS', 'ife', 1, 'hocs.ife');
addStaff('CS_CLOSER', 'ife', 8, 'closer.ife');
addStaff('HEAD_OF_CS', 'lagos', 1, 'hocs.lagos');
addStaff('CS_CLOSER', 'lagos', 4, 'closer.lagos');
addStaff('CS_CLOSER', 'remote', 1, 'closer.remote');
addStaff('CS_CLOSER', 'ghana', 2, 'closer.ghana', ['GHS']);
addStaff('CS_CLOSER', 'kenya', 2, 'closer.kenya', ['KES']);
addStaff('CS_CLOSER', 'tanzania', 1, 'closer.tanzania', ['TZS']);
addStaff('CS_CLOSER', 'zambia', 2, 'closer.zambia', ['ZMW']);
addStaff('HEAD_OF_LOGISTICS', 'lagos', 1, 'hol');
addStaff('STOCK_MANAGER', 'lagos', 2, 'stock');
addStaff('HR_MANAGER', 'lagos', 1, 'hr');
addStaff('FINANCE_OFFICER', 'lagos', 1, 'finance');
addStaff('ACCOUNTANT', 'lagos', 1, 'accountant');
addStaff('MEDIA_BUYER', 'nigz', 2, 'mb.zarvon');
addStaff('HEAD_OF_CS', 'nigz', 1, 'hocs.zarvon');
addStaff('CS_CLOSER', 'nigz', 2, 'closer.zarvon');
addStaff('HR_MANAGER', 'nigz', 1, 'hr.zarvon');
addStaff('CS_CLOSER', 'ghz', 1, 'closer.ghzarvon', ['GHS']);
addStaff('CS_CLOSER', 'kez', 1, 'closer.kezarvon', ['KES']);
addStaff('CS_CLOSER', 'tzz', 1, 'closer.tzzarvon', ['TZS']);
const GLOBAL_ROLES = new Set(['SUPER_ADMIN', 'ADMIN', 'HEAD_OF_MARKETING', 'HEAD_OF_CS', 'HEAD_OF_LOGISTICS', 'FINANCE_OFFICER', 'ACCOUNTANT', 'HR_MANAGER']);

// ── Customers: fake names, fake numbers in each country's format ──
const CUSTOMER_NAMES: Record<string, { first: string[]; last: string[]; phone: () => string; states: string[] }> = {
  NGN: {
    first: ['Musa', 'Grace', 'Olumide', 'Blessing', 'Chukwudi', 'Fatima', 'Rotimi', 'Joy', 'Samuel', 'Patience', 'Abdullahi', 'Esther', 'Victor', 'Mercy', 'Taiwo', 'Kehinde', 'Peter', 'Comfort', 'Yusuf', 'Rose'],
    last: ['Adewale', 'Okoro', 'Mohammed', 'Ojo', 'Nnamdi', 'Abubakar', 'Okeke', 'Olatunji', 'Etim', 'Usman', 'Akpan', 'Babatunde', 'Onyeka', 'Garba', 'Ogbonna'],
    phone: () => pick(['080', '081', '070', '090']) + String(randInt(10000000, 99999999)),
    states: ['Lagos', 'Oyo', 'Osun', 'Ogun', 'FCT Abuja', 'Rivers', 'Delta', 'Enugu', 'Kaduna', 'Edo', 'Ondo', 'Ekiti', 'Kwara', 'Plateau', 'Anambra', 'Imo'],
  },
  GHS: {
    first: ['Kwame', 'Ama', 'Kofi', 'Akosua', 'Yaw', 'Abena', 'Kwabena', 'Efua'], last: ['Mensah', 'Owusu', 'Boateng', 'Asante', 'Appiah', 'Osei'],
    phone: () => '0' + pick(['24', '54', '20', '55']) + String(randInt(1000000, 9999999)),
    states: ['Greater Accra', 'Ashanti', 'Central', 'Eastern', 'Western', 'Volta'],
  },
  KES: {
    first: ['Wanjiru', 'Otieno', 'Achieng', 'Kamau', 'Njeri', 'Mwangi', 'Wambui', 'Kiprop'], last: ['Odhiambo', 'Kariuki', 'Mutua', 'Wekesa', 'Chebet', 'Ochieng'],
    phone: () => '07' + String(randInt(10000000, 99999999)),
    states: ['Nairobi', 'Mombasa', 'Kisumu', 'Nakuru', 'Kiambu'],
  },
  TZS: {
    first: ['Juma', 'Neema', 'Baraka', 'Rehema', 'Hamisi', 'Zawadi'], last: ['Mushi', 'Mollel', 'Swai', 'Kimaro', 'Mwakyusa'],
    phone: () => '07' + String(randInt(10000000, 99999999)),
    states: ['Dar es Salaam', 'Arusha', 'Mwanza', 'Dodoma'],
  },
  ZMW: {
    first: ['Mwila', 'Chanda', 'Bwalya', 'Mutale', 'Natasha', 'Mulenga'], last: ['Banda', 'Phiri', 'Zulu', 'Tembo', 'Mwale', 'Daka'],
    phone: () => '097' + String(randInt(1000000, 9999999)),
    states: ['Lusaka', 'Copperbelt', 'Central', 'Southern'],
  },
};

// ── Order mix (prod last 30 days, scaled) ──
// [company, currency, servicing branch key, weight]
const MARKETS: ReadonlyArray<readonly [readonly ['YNS' | 'B21', string, string], number]> = [
  [['YNS', 'NGN', 'ife'], 52], [['YNS', 'NGN', 'lagos'], 14], [['YNS', 'NGN', 'remote'], 2],
  [['YNS', 'ZMW', 'zambia'], 8], [['YNS', 'KES', 'kenya'], 2.4], [['YNS', 'GHS', 'ghana'], 2.2], [['YNS', 'TZS', 'tanzania'], 1.5],
  [['B21', 'NGN', 'nigz'], 13], [['B21', 'KES', 'kez'], 0.6], [['B21', 'TZS', 'tzz'], 0.3],
];
const STATUS_MIX = [
  ['UNPROCESSED', 0.6], ['CS_ASSIGNED', 3], ['CS_ENGAGED', 43], ['CONFIRMED', 19], ['AGENT_ASSIGNED', 1.2],
  ['DISPATCHED', 0.8], ['IN_TRANSIT', 0.8], ['DELIVERED', 7], ['REMITTED', 24.6],
] as const;
const SOURCE_MIX = [['edge-form', 90], ['offline', 5], ['online', 2.5], ['delivered_follow_up', 2.5]] as const;
const POST_CONFIRM = new Set(['CONFIRMED', 'AGENT_ASSIGNED', 'DISPATCHED', 'IN_TRANSIT', 'DELIVERED', 'REMITTED']);
const POST_DISPATCH = new Set(['DISPATCHED', 'IN_TRANSIT', 'DELIVERED', 'REMITTED']);
const DELIVERED = new Set(['DELIVERED', 'REMITTED']);

async function main() {
  console.log('Seeding demo-video dataset into yannis_demo…');
  const hash = await bcrypt.hash(PASSWORD, 12);

  await sql.begin(async (trx) => {
    // postgres.js types TransactionSql without its call signature (TS2349); it is a Sql at runtime.
    const tx = trx as unknown as postgres.Sql;
    const [admin] = await tx<{ id: string }[]>`SELECT id FROM users WHERE role = 'SUPER_ADMIN' ORDER BY created_at LIMIT 1`;
    if (!admin) throw new Error('No SUPER_ADMIN: create admin@demo.yannis first');
    await tx`SELECT set_config('yannis.current_user_id', ${admin.id}, true)`;

    // Companies: the migrations' "Default" company becomes Yannis Marketing.
    const [def] = await tx<{ id: string }[]>`SELECT id FROM branch_groups ORDER BY created_at LIMIT 1`;
    const ynsId = def!.id;
    await tx`UPDATE branch_groups SET name = ${YNS.name}, order_prefix = ${YNS.prefix} WHERE id = ${ynsId}`;
    await tx`INSERT INTO branch_groups (id, name, order_prefix) VALUES (${B21.id}, ${B21.name}, ${B21.prefix}) ON CONFLICT (id) DO NOTHING`;
    const coId = { YNS: ynsId, B21: B21.id } as const;

    // Branches
    for (const b of BRANCHES) {
      if (b.id) {
        await tx`UPDATE branches SET name = ${b.name}, code = ${b.code}, group_id = ${coId[b.co]} WHERE id = ${b.id}`;
      } else {
        b.id = uuidv7();
        await tx`INSERT INTO branches (id, name, code, group_id, status) VALUES (${b.id}, ${b.name}, ${b.code}, ${coId[b.co]}, 'ACTIVE')`;
      }
    }
    const br = Object.fromEntries(BRANCHES.map((b) => [b.key, b])) as Record<string, Br>;

    // Countries per company (NGN default exists for the first company already)
    for (const co of ['YNS', 'B21'] as const) {
      for (const c of CURRENCIES) {
        const exists = await tx`SELECT 1 FROM currencies WHERE group_id = ${coId[co]} AND code = ${c.code}`;
        if (exists.length) continue;
        await tx`INSERT INTO currencies (id, group_id, code, symbol, country_name, is_default, active)
          VALUES (${uuidv7()}, ${coId[co]}, ${c.code}, ${c.symbol}, ${c.country}, ${c.isDefault}, true)`;
      }
    }

    // Categories and products
    const catId: Record<string, string> = {};
    for (const [name, co] of Object.entries(CATEGORY_CO)) {
      catId[name] = uuidv7();
      await tx`INSERT INTO product_categories (id, name, brand_name, group_id) VALUES (${catId[name]}, ${name}, ${name}, ${coId[co]})`;
    }
    for (const p of PRODUCTS) {
      p.id = uuidv7();
      await tx`INSERT INTO products (id, name, base_sale_price, cost_price, category_id, category, group_id, status)
        VALUES (${p.id}, ${p.name}, ${sql`${p.price}::numeric`}, ${sql`${Math.round(p.price * 0.22)}::numeric`}, ${catId[p.cat] ?? null}, ${p.cat}, ${coId[p.co]}, 'ACTIVE')`;
    }

    // Offer groups, items and local prices
    const offerItems = new Map<string, Array<Offer & { id: string }>>();
    for (const p of PRODUCTS) {
      if (!p.offers) continue;
      const gid = uuidv7();
      await tx`INSERT INTO offer_groups (id, name, created_by, status) VALUES (${gid}, ${p.offerGroup!}, ${admin.id}, 'ACTIVE')`;
      const items: Array<Offer & { id: string }> = [];
      for (const [i, o] of p.offers.entries()) {
        const id = uuidv7();
        await tx`INSERT INTO offer_group_items (id, offer_group_id, product_id, label, quantity, price, sort_order, status)
          VALUES (${id}, ${gid}, ${p.id!}, ${o.label}, ${o.qty}, ${sql`${o.ngn}::numeric`}, ${i}, 'ACTIVE')`;
        for (const [cur, price] of Object.entries(o.local ?? {})) {
          await tx`INSERT INTO offer_group_item_prices (id, offer_group_item_id, currency_code, price)
            VALUES (${uuidv7()}, ${id}, ${cur}, ${sql`${price}::numeric`})`;
        }
        items.push({ ...o, id });
      }
      offerItems.set(p.id!, items);
    }

    // Staff
    for (const s of STAFF) {
      const b = br[s.branch]!;
      const existing = await tx<{ id: string }[]>`SELECT id FROM users WHERE email = ${s.email}`;
      if (existing[0]) {
        s.id = existing[0].id;
        await tx`UPDATE users SET name = ${s.name}, primary_branch_id = ${b.id!} WHERE id = ${s.id}`;
      } else {
        s.id = uuidv7();
        await tx`INSERT INTO users (id, name, email, password_hash, role, status, scope_global, primary_branch_id)
          VALUES (${s.id}, ${s.name}, ${s.email}, ${hash}, ${s.role}, 'ACTIVE', ${GLOBAL_ROLES.has(s.role)}, ${b.id!})`;
      }
      await tx`INSERT INTO user_branches (user_id, branch_id, is_primary) VALUES (${s.id}, ${b.id!}, true) ON CONFLICT DO NOTHING`;
      for (const cur of s.countries ?? []) {
        await tx`INSERT INTO user_countries (user_id, currency_code, group_id) VALUES (${s.id}, ${cur}, ${coId[b.co]}) ON CONFLICT DO NOTHING`;
      }
    }

    // Delivery partners, locations, stock
    const locsByBranch: Record<string, string[]> = {};
    const warehouseByCo: Record<string, string> = {};
    for (const pt of PARTNERS) {
      const pid = uuidv7();
      await tx`INSERT INTO logistics_providers (id, name, kind, group_id, currency_code, status)
        VALUES (${pid}, ${pt.name}, ${pt.kind ?? 'THIRD_PARTY'}, ${coId[pt.co]}, ${pt.cur}, 'ACTIVE')`;
      for (const ln of pt.locs) {
        const lid = uuidv7();
        await tx`INSERT INTO logistics_locations (id, provider_id, name, address, branch_id, status)
          VALUES (${lid}, ${pid}, ${ln}, ${ln}, ${br[pt.branch!]!.id!}, 'ACTIVE')`;
        if (pt.kind !== 'WAREHOUSE') (locsByBranch[pt.branch!] ??= []).push(lid);
        if (pt.kind === 'WAREHOUSE' && pt.cur === 'NGN') warehouseByCo[pt.co] ??= lid;
        for (const p of PRODUCTS.filter((x) => x.co === pt.co && x.offers)) {
          await tx`INSERT INTO inventory_levels (id, product_id, location_id, branch_id, stock_count, reserved_count)
            VALUES (${uuidv7()}, ${p.id!}, ${lid}, ${br[pt.branch!]!.id!}, ${pt.kind === 'WAREHOUSE' ? randInt(400, 1500) : randInt(20, 120)}, 0)
            ON CONFLICT DO NOTHING`;
        }
      }
    }
    for (const p of PRODUCTS) {
      const cost = Math.round(p.price * 0.22);
      const qty = randInt(3000, 8000);
      await tx`INSERT INTO stock_batches (id, product_id, factory_cost, landing_cost, total_landed_cost, quantity, remaining_quantity)
        VALUES (${uuidv7()}, ${p.id!}, ${sql`${cost}::numeric`}, ${sql`${Math.round(cost * 0.15)}::numeric`}, ${sql`${Math.round(cost * 1.15)}::numeric`}, ${qty}, ${qty})`;
    }

    // Campaigns: one per media buyer and product family, named the way MBs name them
    const mbs = STAFF.filter((s) => s.role === 'MEDIA_BUYER');
    const campaignsByCo: Record<string, Array<{ id: string; mb: Staff; product: Prod }>> = { YNS: [], B21: [] };
    for (const mb of mbs) {
      const co = br[mb.branch]!.co;
      const choices = PRODUCTS.filter((p) => p.co === co && p.offers);
      for (const product of co === 'B21' ? choices : [pick(choices), pick(choices)]) {
        const id = uuidv7();
        await tx`INSERT INTO campaigns (id, name, media_buyer_id, branch_id, product_ids, status)
          VALUES (${id}, ${`${product.name} ${mb.name.split(' ')[0]} FB`}, ${mb.id!}, ${br[mb.branch]!.id!}, ${sql.json([product.id!])}, 'ACTIVE')`;
        campaignsByCo[co]!.push({ id, mb, product });
      }
    }

    // Orders
    const closersByBranch: Record<string, Staff[]> = {};
    for (const s of STAFF.filter((x) => x.role === 'CS_CLOSER')) (closersByBranch[s.branch] ??= []).push(s);
    const now = Date.now();
    let made = 0;
    for (let i = 0; i < ORDERS; i++) {
      const [co, cur, svc] = weighted(MARKETS);
      const status = weighted(STATUS_MIX);
      const source = co === 'YNS' && cur === 'NGN' ? weighted(SOURCE_MIX) : weighted(SOURCE_MIX.slice(0, 3));
      const camp = pick(campaignsByCo[co]!);
      const offers = offerItems.get(camp.product.id!)!.filter((o) => cur === 'NGN' || o.local?.[cur] != null);
      if (!offers.length) { i--; continue; }
      const offer = weighted(offers.map((o, k) => [o, k === 0 ? 5 : k === 1 ? 3 : 1] as const));
      const price = cur === 'NGN' ? offer.ngn : offer.local![cur]!;
      const cn = CUSTOMER_NAMES[cur]!;
      const phone = cn.phone();
      // Older orders are further along; most open work is recent.
      const daysAgo = DELIVERED.has(status) ? randInt(3, 30) : POST_CONFIRM.has(status) ? randInt(0, 12) : weighted([[0, 6], [1, 4], [2, 3], [randInt(3, 20), 3]] as const);
      const createdAt = new Date(now - daysAgo * 86400000 - randInt(0, 10) * 3600000);
      const closer = (svc === 'ife' && rand() < 0.08) ? STAFF[0]! : pick(closersByBranch[svc] ?? closersByBranch.ife!);
      const confirmedAt = POST_CONFIRM.has(status) ? new Date(createdAt.getTime() + randInt(1, 20) * 3600000) : null;
      const dispatchedAt = POST_DISPATCH.has(status) ? new Date(confirmedAt!.getTime() + randInt(10, 40) * 3600000) : null;
      const deliveredAt = DELIVERED.has(status) ? new Date(dispatchedAt!.getTime() + randInt(10, 60) * 3600000) : null;
      const clamp = (d: Date | null) => (d && d.getTime() > now ? new Date(now - 600000) : d);
      const locs = locsByBranch[svc] ?? locsByBranch.ife!;
      const id = uuidv7();
      const items = [{ productId: camp.product.id!, quantity: offer.qty, unitPrice: price, offerLabel: offer.label }];
      await tx`INSERT INTO orders (
          id, status, order_source, branch_id, servicing_branch_id, campaign_id, media_buyer_id, assigned_cs_id,
          logistics_location_id, customer_name, customer_phone, customer_phone_hash, customer_address, delivery_address,
          delivery_state, items, total_amount, landed_cost, currency_code, is_follow_up,
          created_at, confirmed_at, dispatched_at, delivered_at)
        VALUES (
          ${id}, ${status}, ${source}, ${br[camp.mb.branch]!.id!}, ${br[svc]!.id!}, ${camp.id}, ${camp.mb.id!},
          ${status === 'UNPROCESSED' ? null : closer.id!}, ${POST_CONFIRM.has(status) && status !== 'CONFIRMED' ? pick(locs) : null},
          ${`${pick(cn.first)} ${pick(cn.last)}`}, ${phone}, ${hashPhone(phone)},
          ${`${randInt(1, 120)} ${pick(['Market Road', 'Church Street', 'School Road', 'Hospital Road', 'Station Road', 'Palace Way'])}`},
          ${`${randInt(1, 120)} ${pick(['Market Road', 'Church Street', 'School Road', 'Hospital Road', 'Station Road', 'Palace Way'])}`},
          ${pick(cn.states)}, ${sql.json(items)}, ${sql`${price}::numeric`},
          ${POST_CONFIRM.has(status) && cur === 'NGN' ? sql`${Math.round(camp.product.price * 0.22 * 1.15 * offer.qty)}::numeric` : null},
          ${cur}, false, ${createdAt}, ${clamp(confirmedAt)}, ${clamp(dispatchedAt)}, ${clamp(deliveredAt)})`;
      await tx`INSERT INTO order_items (id, order_id, product_id, quantity, unit_price, offer_label)
        VALUES (${uuidv7()}, ${id}, ${camp.product.id!}, ${offer.qty}, ${sql`${price}::numeric`}, ${offer.label})`;
      made++;
    }
    console.log(`  ${made} orders`);
  });

  // The demo closer's bell: the same notifications the app sends a closer (order:assigned,
  // order:assigned_bulk, order:retracked), on her own orders, so the bell is not empty on camera.
  await sql`DELETE FROM notifications WHERE user_id = (SELECT id FROM users WHERE email = 'closer.demo@yannis.demo')`;
  const mine = await sql`SELECT * FROM (SELECT DISTINCT ON (o.customer_name) o.id, o.order_number, o.customer_name, o.total_amount, coalesce(o.servicing_branch_id, o.branch_id) AS branch_id, o.created_at
    FROM orders o JOIN users u ON u.id = o.assigned_cs_id
    WHERE u.email = 'closer.demo@yannis.demo' AND o.status = 'CS_ASSIGNED' ORDER BY o.customer_name, o.created_at DESC) x
    ORDER BY created_at DESC LIMIT 6`;
  const closerId = (await sql`SELECT id FROM users WHERE email = 'closer.demo@yannis.demo'`)[0]!.id;
  const naira = (v: string) => `₦${Number(v).toLocaleString('en-NG', { maximumFractionDigits: 0 })}`;
  const note = (type: string, title: string, body: string, data: object, minsAgo: number, read: boolean, branchId: string | null) =>
    sql`INSERT INTO notifications (id, user_id, type, title, body, data, read, branch_id, created_at)
      VALUES (${uuidv7()}, ${closerId}, ${type}, ${title}, ${body}, ${sql.json(data as never)}, ${read}, ${branchId},
              now() - make_interval(mins => ${minsAgo}))`;
  for (const [i, o] of mine.entries()) {
    await note('order:assigned', 'Order assigned to you', `${o.customer_name} · ${naira(o.total_amount)}`,
      { orderId: o.id, customerName: o.customer_name, totalAmount: o.total_amount, assignedBy: 'Segun Ajayi' },
      [4, 11, 26, 75, 190, 420][i]!, i >= 3, o.branch_id);
  }
  if (mine[0]) {
    await note('order:assigned_bulk', 'Orders assigned to you', '5 orders added to your queue. Tap to start calling.',
      { count: 5, orderIds: mine.slice(0, 5).map((o) => o.id) }, 600, true, mine[0].branch_id);
    const label = `YNS-${mine[5]?.order_number ?? mine[0].order_number}`;
    await note('order:retracked', `Order retracked: ${label}`, `${label} was moved back to CS_ENGAGED. Please review.`,
      { orderId: (mine[5] ?? mine[0]).id, toStatus: 'CS_ENGAGED' }, 35, false, mine[0].branch_id);
  }
  console.log('  closer notifications');

  const counts = await sql`SELECT bg.order_prefix, o.currency_code, count(*)::int n
    FROM orders o JOIN branches b ON b.id = o.servicing_branch_id JOIN branch_groups bg ON bg.id = b.group_id
    GROUP BY 1, 2 ORDER BY 1, 3 DESC`;
  console.table(counts);
  console.log(`Demo logins (password ${PASSWORD}): closer.demo@yannis.demo (CS Closer, Ile-Ife), admin@demo.yannis (Super Admin), hocs.ife@yannis.demo, mb.lagos1@yannis.demo, hol@yannis.demo, finance@yannis.demo …`);
  await sql.end();
}

main().catch(async (e) => { console.error('SEED FAILED:', e); await sql.end(); process.exit(1); });
