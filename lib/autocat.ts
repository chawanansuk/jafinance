import { categoryGroup } from './categories';
import type { RulesState } from './types';

/**
 * Ordered keyword → category table used to auto-categorize newly entered or
 * imported rows. First match wins. All matching is case-insensitive substring
 * over "merchant + desc". Purely local — no network.
 */
const KEYWORD_TABLE: { kw: string[]; category: string; venue?: true }[] = [
  // debt settlement — must come first so it isn't caught by generic bank/transfer keywords
  { kw: ['ชำระบัตร', 'ชำระค่าบัตร', 'จ่ายบัตร', 'ชำระยอดบัตร', 'บัตรเครดิต', 'credit card payment', 'cc payment', 'uob premier', 'card payment'], category: 'ชำระบัตรเครดิต' },
  // cash withdrawals next: the ATM's location is often a shop ("ATM 7-11 สาทร"),
  // and a venue keyword later in the table would otherwise claim the row
  { kw: ['atm', 'ถอนเงิน', 'withdraw', 'ถอน'], category: 'ถอนเงินสด' },
  { kw: ['grab', 'lineman', 'foodpanda', 'gojek', 'bolt'], category: 'Grab/เดลิเวอรี่/แท็กซี่' },
  { kw: ['7-eleven', '7-11', '7 11', 'seven', 'เซเว่น', 'cj more', 'lawson', 'familymart', 'super turtle', 'turtle shop'], category: 'ร้านสะดวกซื้อ' },
  { kw: ['lotus', 'โลตัส', 'donki', 'tops', 'big c', 'bigc', 'makro', 'แม็คโคร', 'villa market', 'gourmet', 'food hall', 'foodland', 'tesco', 'grocery', 'supermarket', 'ซูเปอร์', 'lemon farm', 'the mall group', 'cp axtra'], category: 'ห้าง/ซูเปอร์มาร์เก็ต', venue: true },
  // a restaurant with "Cafe" in its name ("Kin Donburi Cafe") is still a restaurant
  { kw: ['donburi'], category: 'อาหาร/ร้านอาหาร' },
  { kw: ['starbucks', 'cafe', 'café', 'คาเฟ่', 'coffee', 'กาแฟ', 'amazon coffee', 'amz_', 'อเมซอน', 'black canyon', 'แบล็ค แคนยอน', 'bakery', 'เบเกอรี่', 'ขนม', 'dessert', 'คอฟฟี่', 'donut', 'โดนัท', 'vending', 'เวนดิ้ง', 'coconut 100', 'โคโค่ออนทรี'], category: 'คาเฟ่/ขนม' },
  { kw: ['sushiro', 'mk ', 'sukishi', 'suki', 'สุกี้', 'yayoi', 'fast food', 'kfc', 'mcdonald', 'burger', 'pizza', 'ร้านอาหาร', 'restaurant', 'ตามสั่ง', 'noodle', 'ก๋วยเตี๋ยว', 'izakaya', 'katsu', 'shabu', 'fuji', 'maguro', 'rosniyom', 'sushi', 'ramen', 'ราเมน', 'hachiban', 'ฮะจิบัง', 'din tai fung', 'bar b q', 'bar bq', 'บาร์บีคิว', 'tavern', 'yamachan', 'oishi', 'อร่อย', 'curry', 'แกง', 'steak', 'สเต็ก', 'buffet', 'บุฟเฟ่ต์', ' ครัว', 'ร้านครัว', '(ครัว', 'ผลไม้', 'มะม่วง', 'ข้าวหมู', 'ข้าวมันไก่', 'ข้าวขาหมู', 'ข้าวต้ม', 'aim dhram', 'cuisine', 'ootoya', 'lim laongow', 'lim lao ngow', 'wongnai merchant'], category: 'อาหาร/ร้านอาหาร' },
  { kw: ['สินธร ฟู้ด'], category: 'อาหาร/ร้านค้า' },
  { kw: ['booking', 'agoda', 'airbnb', 'hotel', 'centara', 'โรงแรม', 'resort', 'expedia', 'traveloka', 'trip.com'], category: 'ที่พัก/ท่องเที่ยว' },
  { kw: ['shell', 'ptt', 'bsrc', 'esso', 'caltex', 'bangchak', 'บางจาก', 'ปตท', 'ปั๊ม', 'น้ำมัน', 'fuel', 'petrol', 'oil ltd', 'oil co', 'prime energy', 'max card', 'แมกซ์ การ์ด'], category: 'น้ำมัน/ปั๊ม' },
  { kw: ['hospital', 'hosp', 'christian hos', 'โรงพยาบาล', 'รพ.', 'จิตเวช', 'clinic', 'คลินิก', 'pharma', 'ร้านยา', 'dental', 'ทันตกรรม', 'watsons', 'boots', 'guardian', 'iserviceccp', 'save drug', 'เซฟดรัก', 'เมดแคร์'], category: 'โรงพยาบาล/สุขภาพ' },
  { kw: ['netflix', 'spotify', 'youtube', 'google', 'apple.com', 'icloud', 'disney', 'hbo', 'subscription', 'openai', 'chatgpt', 'microsoft'], category: 'ซับสคริปชั่น/ดิจิทัล' },
  { kw: ['lazada', 'shopee', 'amazon', 'aliexpress', 'tiktok shop'], category: 'ช้อปออนไลน์' },
  { kw: ['bts', 'mrt', 'เอ็มอาร์ที', 'แมงมุม', 'carpark', 'car park', 'parking', 'ที่จอดรถ', 'ค่าจอดรถ', 'taxi', 'แท็กซี่', 'รถไฟฟ้า', 'รถเมล์', 'ขนส่ง', 'bem', 'arl', 'แอร์พอร์ต', 'car rent', 'ticket machine'], category: 'เดินทาง/ขนส่ง' },
  { kw: ['uniqlo', 'h&m', 'zara', 'muji', 'เสื้อผ้า', 'fashion', 'shoe', 'รองเท้า', 'sribusana', 'ศรีบุษณา'], category: 'เสื้อผ้า/แฟชั่น' },
  { kw: ['otteri', 'laundry', 'laundromat', 'wash and dry', 'ไทกิ-ยู วอช', 'ซักผ้า', 'ซักรีด', 'ซักอบรีด'], category: 'ค่าซักผ้า' },
  { kw: ['truemoney', 'ทรู มันนี่', 'wallet', 'วอลเล็ต', 'เติมเงิน', 'top up', 'topup'], category: 'เติมเงิน/วอลเล็ต' },
  { kw: ['aud', 'ค่าบริการรายวัน'], category: 'ค่าบริการรายวัน (AUD)' },
  { kw: ['school', 'โรงเรียน', 'การศึกษา', 'tuition', 'ค่าเทอม', 'เด็ก', 'kidzoona', 'playhouse', 'harborland', 'fun pavilion'], category: 'การศึกษา/เด็ก' },
  { kw: ['homepro', 'home product'], category: 'ห้าง/ช้อปปิ้ง' },
  { kw: ['โอน', 'transfer', 'พร้อมเพย์', 'promptpay', 'bbl', 'ktb', 'scb', 'kbank'], category: 'โอนเงิน/บุคคล' },
];

// Payment-rail phrases that appear in almost every statement desc. They must
// NOT drive categorization: "MAKE by KBank ..." would match the bank keywords
// ('kbank'/'scb') in the transfer row and pull every shop payment into
// โอนเงิน/บุคคล. Stripped from the (lowercased) haystack before matching.
const CHANNEL_NOISE: RegExp[] = [
  /make\s*by\s*k\s*bank/g, // MAKE by KBank (OCR may pad spaces)
  /internet\/mobile\s+\S+/g, // Internet/Mobile SCB
  /เพื่อชำระ\s*ref\s*\S+/g, // เพื่อชำระ Ref X3115
  /scb\s*มณี\s*shop/g, // SCB มณี SHOP (merchant-side POS rail)
  /k\s*plus/g, // K PLUS channel
];

function stripChannelNoise(hay: string): string {
  let out = hay;
  for (const re of CHANNEL_NOISE) out = out.replace(re, ' ');
  return out;
}

// Grab fares below this are treated as a ride (transport), not food delivery.
export const GRAB_RIDE_MAX = 120;

/**
 * Amount-aware refinement applied on top of a resolved category.
 * A cheap Grab charge is a taxi/ride → "เดินทาง/ขนส่ง"; a pricier one stays
 * food delivery. Only adjusts when the category is still the default Grab one.
 */
export function refineCategory(merchant: string, desc: string, category: string, amount: number): string {
  if (
    category === 'Grab/เดลิเวอรี่/แท็กซี่' &&
    /grab/.test(`${merchant} ${desc}`.toLowerCase()) &&
    amount > 0 && amount < GRAB_RIDE_MAX
  ) {
    return 'เดินทาง/ขนส่ง';
  }
  return category;
}

/**
 * Resolve a category for a row. Priority:
 *   1. exact merchant rule (user-defined)
 *   2. keyword table match
 *   3. fallback
 * When `amount` is given, an amount-aware refinement (e.g. Grab rides) applies.
 */
export function autoCategorize(merchant: string, desc: string, rules: RulesState = {}, amount?: number): string {
  const rule = rules[merchant];
  if (rule?.category) return rule.category;
  const hay = stripChannelNoise(`${merchant} ${desc}`.toLowerCase());
  let category = 'ค่าใช้จ่ายอื่น';
  // Two passes. A VENUE keyword ('lotus', 'big c', 'tops'…) names the place a
  // charge happened, not what was bought: "SHABUSHI BIG C SARABURI" is a shabu
  // restaurant inside a Big C, and plain first-match-wins would file it under
  // ห้าง/ซูเปอร์มาร์เก็ต. So any specific merchant keyword is tried first, and
  // the venue rows only decide rows nothing else claimed.
  for (const pass of [false, true]) {
    for (const { kw, category: c, venue } of KEYWORD_TABLE) {
      if (!!venue !== pass) continue;
      if (kw.some((k) => hay.includes(k))) { category = c; break; }
    }
    if (category !== 'ค่าใช้จ่ายอื่น') break;
  }
  return amount != null ? refineCategory(merchant, desc, category, amount) : category;
}

export function autoGroup(category: string) {
  return categoryGroup(category);
}

/**
 * One-time repair for rows imported while the channel-noise bug was live:
 * their desc carries a payment-rail phrase (MAKE by KBank / SCB มณี SHOP / …)
 * that used to match the bank keywords and mislabel them โอนเงิน/บุคคล. Only
 * rows still carrying that exact label AND channel noise are re-derived —
 * real transfers re-resolve to โอนเงิน/บุคคล (via โอน/พร้อมเพย์ in the desc)
 * and stay untouched, so the pass is idempotent. Per-id user overrides live
 * elsewhere and always win over this.
 */
export function repairChannelNoiseCategories<
  T extends { category: string; group: string; merchant: string; desc: string; amount: number },
>(rows: T[]): { rows: T[]; changed: number } {
  let changed = 0;
  const out = rows.map((r) => {
    if (r.category !== 'โอนเงิน/บุคคล') return r;
    const hay = `${r.merchant} ${r.desc}`.toLowerCase();
    const noisy = CHANNEL_NOISE.some((re) => {
      re.lastIndex = 0; // /g/ regexes are stateful under .test()
      return re.test(hay);
    });
    if (!noisy) return r;
    const category = autoCategorize(r.merchant, r.desc, {}, r.amount);
    if (category === r.category) return r;
    changed++;
    return { ...r, category, group: categoryGroup(category) };
  });
  return changed ? { rows: out, changed } : { rows, changed: 0 };
}
