// محفظتي — مزامنة تلقائية (تشتغل في GitHub Actions، مو في الجوال).
// 1) تسحب تقرير IBKR Flex (للقراءة فقط: ما يقدر ينفذ صفقات)
// 2) تبني لقطة المراكز والكاش وأسعار الصرف
// 3) اختياري: رأي مجلس من نماذج مجانية (OpenRouter) — يُرسل له نسب مئوية فقط، بدون أي مبلغ
// 4) تشفّر كل شي (AES-256-GCM، مفتاح من كلمة سرك عبر PBKDF2) وتحفظه في vault.json
// قاعدة: هذا الملف ما يطبع أي رقم من الحساب في السجل، لأن سجلات المستودع العام مكشوفة.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { webcrypto as crypto } from 'node:crypto';
import vm from 'node:vm';

const ENV = process.env;
const FUND_MAP = { EQQQ: 'EQQQ', XNAQ: 'XNAQ', ZPRV: 'ZPRV', XMME: 'XMME', SGLN: 'SGLN' };
const log = (...a) => console.log('[sync]', ...a);

// ---------- IBKR Flex ----------
export function attrs(tag) { const o = {}; for (const m of tag.matchAll(/([A-Za-z0-9_]+)="([^"]*)"/g)) o[m[1]] = m[2]; return o; }
export function parseFlex(xml) {
  const pos = {}, fx = {}; let cash = null, date = null;
  for (const m of xml.matchAll(/<OpenPosition\b[^>]*\/?>/g)) {
    const a = attrs(m[0]); const t = FUND_MAP[(a.symbol || '').split(' ')[0]]; if (!t) continue;
    if (a.levelOfDetail && a.levelOfDetail !== 'SUMMARY') continue;
    const qty = +a.position, price = +a.markPrice, cost = +(a.costBasisPrice || a.openPrice);
    if (!(qty > 0)) continue;
    pos[t] = { qty: (pos[t]?.qty || 0) + qty, price, cost };
    if (a.currency && a.currency !== 'USD' && +a.fxRateToBase > 0) fx[a.currency] = +a.fxRateToBase;
    date = a.reportDate || date;
  }
  for (const m of xml.matchAll(/<ConversionRate\b[^>]*\/?>/g)) { const a = attrs(m[0]); if (a.toCurrency === 'USD' && +a.rate > 0 && !fx[a.fromCurrency]) fx[a.fromCurrency] = +a.rate; }
  for (const m of xml.matchAll(/<CashReportCurrency\b[^>]*\/?>/g)) { const a = attrs(m[0]); if (a.currency === 'BASE_SUMMARY' && a.endingCash != null) cash = +a.endingCash; }
  const st = xml.match(/<FlexStatement\b[^>]*>/); if (st) { const a = attrs(st[0]); date = a.toDate || a.whenGenerated?.slice(0, 8) || date; }
  if (date && /^\d{8}$/.test(date)) date = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`;
  return { positions: pos, fx, cash, date };
}
async function fetchFlex(token, query) {
  const base = 'https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService';
  const r1 = await (await fetch(`${base}/SendRequest?t=${encodeURIComponent(token)}&q=${encodeURIComponent(query)}&v=3`, { headers: { 'User-Agent': 'mahfazati-sync/1' } })).text();
  const ref = (r1.match(/<ReferenceCode>([^<]+)</) || [])[1], url = (r1.match(/<Url>([^<]+)</) || [])[1] || `${base}/GetStatement`;
  if (!ref) throw new Error('Flex SendRequest failed: ' + ((r1.match(/<ErrorMessage>([^<]+)</) || [])[1] || 'no reference code'));
  for (let i = 0; i < 12; i++) {
    await new Promise(r => setTimeout(r, i ? 10000 : 5000));
    const x = await (await fetch(`${url}?q=${encodeURIComponent(ref)}&t=${encodeURIComponent(token)}&v=3`, { headers: { 'User-Agent': 'mahfazati-sync/1' } })).text();
    if (x.includes('<FlexQueryResponse') || x.includes('<FlexStatements')) return x;
    const code = (x.match(/<ErrorCode>(\d+)</) || [])[1];
    if (code && code !== '1019') throw new Error('Flex GetStatement error ' + code + ': ' + ((x.match(/<ErrorMessage>([^<]+)</) || [])[1] || ''));
  }
  throw new Error('Flex statement not ready after 2 minutes');
}

// ---------- التشفير ----------
const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = u => Buffer.from(u).toString('base64'), unb64 = s => new Uint8Array(Buffer.from(s, 'base64'));
async function keyFrom(pass, salt, iter) {
  const k = await crypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' }, k, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
export async function seal(obj, pass, iter = 310000) {
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await keyFrom(pass, salt, iter), enc.encode(JSON.stringify(obj)));
  return { v: 1, alg: 'AES-256-GCM/PBKDF2-SHA256', iter, salt: b64(salt), iv: b64(iv), ct: b64(new Uint8Array(ct)) };
}
export async function open(vault, pass) {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(vault.iv) }, await keyFrom(pass, unb64(vault.salt), vault.iter), unb64(vault.ct));
  return JSON.parse(dec.decode(pt));
}

// ---------- رأي المجلس (نماذج مجانية) ----------
function loadEngine(dir) { const ctx = { window: {}, globalThis: {} }; vm.createContext(ctx); for (const f of ['data.js', 'engine.js']) vm.runInContext(readFileSync(`${dir}/${f}`, 'utf8'), ctx); return { D: ctx.window.IIS_DATA, I: ctx.window.IIS || ctx.globalThis.IIS }; }
export function summary(snap, dir) {
  const { D, I } = loadEngine(dir);
  const state = { settings: { bhd: 0.376, targets: { NQ: 40, SV: 35, EM: 15, AU: 10 }, maxSleeve: 60, feePlan: 'fixed', limitPad: 0.5, splitBD: 1000 },
    funds: [{ t: 'EQQQ', sleeve: 'NQ', ccy: 'GBP' }, { t: 'XNAQ', sleeve: 'NQ', ccy: 'GBP' }, { t: 'ZPRV', sleeve: 'SV', ccy: 'EUR' }, { t: 'XMME', sleeve: 'EM', ccy: 'USD' }, { t: 'SGLN', sleeve: 'AU', ccy: 'GBP' }],
    positions: snap.positions, cash: snap.cash || 0, fx: snap.fx };
  const v = I.valuation(state), be = I.breakeven(state, D, { scenario: 'hist', n: 3000 }), beL = I.breakeven(state, D, { scenario: 'low', n: 3000 });
  const att = I.attribution(v);
  return { pnl_pct: +v.pnlPct.toFixed(1), weights_pct: Object.fromEntries(v.sleeves.map(s => [s.s, +s.w.toFixed(1)])), targets_pct: state.settings.targets,
    loss_share_pct: Object.fromEntries(att.map(a => [a.s, Math.round(100 * a.shareOfNet)])), recovery_median_months: { hist: be?.medianMonths, pessimistic: beL?.medianMonths },
    never_recover_15y_pct: { hist: +(100 * (be?.never || 0)).toFixed(1), pessimistic: +(100 * (beL?.never || 0)).toFixed(1) } };
}
async function council(sum, key, models) {
  const prompt = `أنت مستشار حذر لمستثمر في البحرين، خطته 15 سنة: ناسداك 40% / قيمة صغيرة 35% / أسواق ناشئة 15% / ذهب 10%، شراء فقط، لا بيع أبدًا، كل إيداع للجزء الأكثر نقصًا، مراجعة كل 6 شهور.
بيانات اليوم (نسب فقط): ${JSON.stringify(sum)}
اكتب بالعربي الخليجي، 5 نقاط قصيرة كحد أقصى: الوضع، هل هو طبيعي، أكبر مخاطرة، وش يسوي (بدون بيع)، ونقطة للمراجعة. لا تتوقع اتجاه السوق ولا تخترع أرقام غير الموجودة.`;
  for (const model of models) {
    try {
      const r = await fetch('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], max_tokens: 700, temperature: 0.3 }) });
      if (!r.ok) { log('council model failed', model, r.status); continue; }
      const j = await r.json(); const text = j.choices?.[0]?.message?.content?.trim();
      if (text) return { model, text };
    } catch (e) { log('council error', model, e.message); }
  }
  return null;
}

// ---------- التشغيل ----------
async function main() {
  const pass = ENV.APP_PASSPHRASE; if (!pass || pass.length < 12) throw new Error('APP_PASSPHRASE secret missing or shorter than 12 characters');
  let xml;
  if (ENV.FLEX_XML_FILE) xml = readFileSync(ENV.FLEX_XML_FILE, 'utf8');           // للاختبار المحلي فقط
  else { if (!ENV.IBKR_FLEX_TOKEN || !ENV.IBKR_FLEX_QUERY) throw new Error('IBKR_FLEX_TOKEN / IBKR_FLEX_QUERY secrets missing'); xml = await fetchFlex(ENV.IBKR_FLEX_TOKEN, ENV.IBKR_FLEX_QUERY); }
  const snap = parseFlex(xml); const n = Object.keys(snap.positions).length;
  if (!n) throw new Error('no plan funds found in the Flex report: check the query includes Open Positions');
  snap.date = snap.date || new Date().toISOString().slice(0, 10); snap.synced = new Date().toISOString();
  const out = ENV.VAULT_FILE || 'vault.json'; let prev = { history: [] };
  if (existsSync(out)) { try { prev = await open(JSON.parse(readFileSync(out, 'utf8')), pass); } catch { log('previous vault could not be opened (passphrase changed?): starting a new history'); } }
  const sum = summary(snap, ENV.APP_DIR || '.');
  let ai = prev.ai || null;
  if (ENV.OPENROUTER_API_KEY) { const c = await council(sum, ENV.OPENROUTER_API_KEY, (ENV.OPENROUTER_MODELS || 'nvidia/nemotron-3-ultra-550b-a55b:free,google/gemma-4-31b-it:free').split(',')); if (c) ai = { date: snap.date, ...c }; }
  const history = (prev.history || []).filter(h => h.date !== snap.date); history.push({ date: snap.date, positions: snap.positions, cash: snap.cash, fx: snap.fx }); history.sort((a, b) => a.date < b.date ? -1 : 1);
  writeFileSync(out, JSON.stringify(await seal({ latest: snap, summary: sum, ai, history: history.slice(-800) }, pass)));
  log(`ok: ${n} funds, history ${history.length} days, council ${ai && ai.date === snap.date ? 'updated' : 'unchanged'}`); // بدون أرقام
}
if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { console.error('[sync] FAILED:', e.message); process.exit(1); });
