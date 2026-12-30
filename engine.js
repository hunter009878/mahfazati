/* محفظتي — محرك الحسابات (يشتغل في الجوال بدون نت).
   نفس قواعد نظام IIS: شراء فقط، كل إيداع للجزء الأكثر نقصًا، وحدات كاملة، أوامر Limit،
   لا شراء في جزء يتعدى 60%، محاكاة bootstrap دائرية بكتل 12 شهر، وثلاث سيناريوهات
   (تاريخي / تقييمات / متشائم) بنفس طريقة goals_engine في النظام.
   لا يوجد هنا أي رقم من حساب المستخدم: كل البيانات الشخصية تدخل من التطبيق وتنحفظ في الجوال. */
(function (root) {
  'use strict';
  const SLEEVES = ['NQ', 'SV', 'EM', 'AU'];
  const NAME = { NQ: 'ناسداك', SV: 'القيمة الصغيرة', EM: 'الأسواق الناشئة', AU: 'الذهب' };

  // ---------- أدوات ----------
  function rng(seed) { // mulberry32: نتائج ثابتة لنفس المدخلات
    let a = seed >>> 0;
    return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  }
  const sum = a => a.reduce((x, y) => x + y, 0);
  const mean = a => sum(a) / a.length;
  const variance = a => { const m = mean(a); return sum(a.map(x => (x - m) ** 2)) / (a.length - 1); };
  function pct(sorted, q) { if (!sorted.length) return NaN; const i = Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1)))); return sorted[i]; }
  const sortNum = a => a.slice().sort((x, y) => x - y);
  function bandOf(t) { const w = Math.min(5, 0.25 * t); return [t - w, t + w]; } // قاعدة 5/25

  // ---------- العوائد ----------
  function returnsMatrix(data, scenario) {
    // يرجع مصفوفة [شهر][جزء] لعوائد شهرية. scenario: hist | base | low
    const n = data.r.NQ.length, M = [];
    const cols = {};
    for (const s of SLEEVES) {
      let r = data.r[s].slice();
      if (scenario === 'base' || scenario === 'low') {
        const g = data.cma[scenario][s] / 100, v = variance(r);
        const target = Math.pow(1 + g, 1 / 12) - 1 + 0.5 * v, m = mean(r);
        r = r.map(x => x - m + target);
      }
      cols[s] = r;
    }
    for (let i = 0; i < n; i++) M.push(SLEEVES.map(s => cols[s][i]));
    return M;
  }
  function geoAnnual(data, s) { const r = data.r[s]; let p = 1; for (const x of r) p *= 1 + x; return Math.pow(p, 12 / r.length) - 1; }

  // مولّد مسارات: bootstrap دائري بكتل 12 شهر
  function pathIndex(R, months, rand, block) {
    block = block || 12; const m = R.length, idx = new Array(months);
    for (let t = 0; t < months; t += block) { const s = Math.floor(rand() * m); for (let k = 0; k < block && t + k < months; k++) idx[t + k] = (s + k) % m; }
    return idx;
  }

  // ---------- التقييم ----------
  function valuation(state) {
    const fx = Object.assign({ USD: 1 }, state.fx || {});
    const rows = [], sl = {}; SLEEVES.forEach(s => sl[s] = { value: 0, cost: 0 });
    let value = 0, cost = 0;
    for (const f of state.funds) {
      const p = (state.positions || {})[f.t]; if (!p || !(p.qty > 0)) continue;
      const k = fx[f.ccy] || 1, v = p.qty * p.price * k, c = p.qty * (p.cost || p.price) * k;
      rows.push({ t: f.t, sleeve: f.sleeve, ccy: f.ccy, qty: p.qty, price: p.price, avg: p.cost, value: v, cost: c, pnl: v - c, pnlPct: c ? (v / c - 1) * 100 : 0 });
      sl[f.sleeve].value += v; sl[f.sleeve].cost += c; value += v; cost += c;
    }
    const cash = +state.cash || 0, nav = value + cash, T = state.settings.targets;
    const sleeves = SLEEVES.map(s => {
      const w = nav ? 100 * sl[s].value / nav : 0, t = +T[s] || 0, b = bandOf(t);
      return { s, name: NAME[s], value: sl[s].value, cost: sl[s].cost, pnl: sl[s].value - sl[s].cost, w, t, gap: t - w, band: b, outside: nav > 0 && (w < b[0] || w > b[1]) };
    });
    return { rows, sleeves, value, cost, cash, nav, pnl: value - cost, pnlPct: cost ? (value / cost - 1) * 100 : 0, cashW: nav ? 100 * cash / nav : 0 };
  }

  // توزيع الخسارة على الأجزاء
  function attribution(val) {
    const loss = val.sleeves.filter(x => x.pnl < 0), gross = -sum(loss.map(x => x.pnl)), net = -val.pnl;
    return val.sleeves.map(x => ({ s: x.s, name: x.name, pnl: x.pnl, shareOfNet: net > 0 ? Math.max(0, -x.pnl) / net : 0, shareOfGross: gross > 0 ? Math.max(0, -x.pnl) / gross : 0 }));
  }

  // ---------- العمولة ----------
  function commission(fees, listing, valueLocal, shares, plan) {
    const row = ((fees.plans || {})[plan || 'fixed'] || {})[listing]; if (!row) return 0;
    let c = row.per_share ? row.per_share * (shares || 0) : row.pct * valueLocal;
    c = Math.max(c, row.min || 0); if (row.max_pct) c = Math.min(c, row.max_pct * valueLocal);
    return c + (row.extra || 0); // بعملة السوق
  }

  // ---------- قرار الإيداع ----------
  // قاعدة الخطة: الإيداع الصغير = أمر Limit واحد للجزء الأكثر نقصًا. الإيداع الكبير (>= splitBD): وحدة وحدة للأكثر نقصًا.
  function depositPlan(state, depositBD, opts) {
    opts = opts || {}; const S = state.settings, fx = Object.assign({ USD: 1 }, state.fx), fees = opts.fees || { plans: {} };
    const val = valuation(state); const cashUSD = depositBD / S.bhd + (opts.includeCash ? val.cash : 0);
    const buyable = state.funds.filter(f => f.buy && state.positions[f.t] && state.positions[f.t].price > 0);
    const hold = {}; SLEEVES.forEach(s => hold[s] = val.sleeves.find(x => x.s === s).value);
    const navAfter = val.nav + depositBD / S.bhd;
    const orders = {}; let left = cashUSD, feesUSD = 0; const notes = [];
    const fundOf = s => buyable.find(f => f.sleeve === s);
    const limitOf = f => +(state.positions[f.t].price * (1 + (S.limitPad || 0.5) / 100)).toFixed(2);
    function unitCostUSD(f, n) { const lp = limitOf(f), k = fx[f.ccy] || 1, local = lp * n; return { local, usd: local * k, fee: commission(fees, f.listing, local, n, S.feePlan) * k }; }
    function gapAfter(s) { return S.targets[s] - 100 * hold[s] / navAfter; }
    function legal(s, addUSD) { return 100 * (hold[s] + addUSD) / navAfter <= (S.maxSleeve || 60) + 1e-9; }
    const big = depositBD >= (S.splitBD || 1000);
    if (!buyable.length) return { status: 'NO_PRICES', orders: [], left: cashUSD, notes: ['أدخل سعر الصناديق اللي تشتري منها (XNAQ وغيره) في صفحة المحفظة.'] };
    if (!big) {
      const ranked = SLEEVES.filter(s => fundOf(s)).sort((a, b) => gapAfter(b) - gapAfter(a));
      for (const s of ranked) {
        const f = fundOf(s); const one = unitCostUSD(f, 1);
        let n = Math.floor(left / one.usd);
        while (n > 0) { const c = unitCostUSD(f, n); if (c.usd + c.fee <= left && legal(s, c.usd)) break; n--; }
        if (n > 0) { const c = unitCostUSD(f, n); orders[f.t] = n; left -= c.usd + c.fee; feesUSD += c.fee; hold[s] += c.usd; break; }
        notes.push(`${NAME[s]}: المبلغ ما يكفي لوحدة وحدة من ${f.t}، أو الشراء يخلي الجزء فوق ${S.maxSleeve || 60}%.`);
      }
    } else {
      let guard = 0;
      while (guard++ < 10000) {
        const ranked = SLEEVES.filter(s => fundOf(s)).sort((a, b) => gapAfter(b) - gapAfter(a));
        let done = false;
        for (const s of ranked) {
          if (gapAfter(s) <= 0) continue;
          const f = fundOf(s), cur = orders[f.t] || 0, before = cur ? unitCostUSD(f, cur) : { usd: 0, fee: 0 }, after = unitCostUSD(f, cur + 1);
          const extra = (after.usd + after.fee) - (before.usd + before.fee);
          if (extra <= left && legal(s, after.usd - before.usd)) { orders[f.t] = cur + 1; left -= extra; feesUSD += after.fee - before.fee; hold[s] += after.usd - before.usd; done = true; break; }
        }
        if (!done) break;
      }
    }
    const list = Object.entries(orders).map(([t, n]) => { const f = state.funds.find(x => x.t === t), c = unitCostUSD(f, n); return { t, sleeve: f.sleeve, qty: n, limit: limitOf(f), ccy: f.ccy, local: c.local, usd: c.usd, feeUSD: c.fee, feePct: c.usd ? 100 * c.fee / c.usd : 0 }; });
    const maxFeePct = Math.max(0, ...list.map(o => o.feePct));
    const checks = [
      { ok: list.every(o => Number.isInteger(o.qty) && o.qty > 0), txt: 'وحدات كاملة' },
      { ok: true, txt: 'شراء فقط، بدون أي بيع' },
      { ok: true, txt: 'أوامر Limit فقط' },
      { ok: maxFeePct <= 1, txt: `العمولة ≤ 1% (الحالية ${maxFeePct.toFixed(2)}%)` },
      { ok: left >= -1e-6, txt: 'ما يتعدى المبلغ المتاح' },
      { ok: SLEEVES.every(s => 100 * hold[s] / navAfter <= (S.maxSleeve || 60) + 1e-9 || !list.some(o => o.sleeve === s)), txt: `ما في شراء يخلي أي جزء فوق ${S.maxSleeve || 60}%` },
      { ok: !stale(state, 2), txt: 'الأسعار عمرها يومين أو أقل' }
    ];
    const status = !list.length ? 'HOLD_CASH' : checks.every(c => c.ok) ? 'READY' : 'CHECK';
    const after = SLEEVES.map(s => ({ s, w: 100 * hold[s] / navAfter, t: S.targets[s] }));
    return { status, orders: list, left, feesUSD, checks, after, notes, mode: big ? 'split' : 'single', feesVerified: !!fees.verified };
  }
  function daysSince(d) { if (!d) return Infinity; return (Date.now() - new Date(d + 'T12:00:00').getTime()) / 864e5; }
  function stale(state, days) { return daysSince(state.pricesDate) > days; }

  // ---------- محاكاة الاسترداد ----------
  function breakeven(state, data, opt) {
    opt = Object.assign({ scenario: 'hist', n: 6000, months: 180, depositBD: 0, seed: 7 }, opt || {});
    const val = valuation(state); if (!val.cost) return null;
    const R = returnsMatrix(data, opt.scenario), rand = rng(opt.seed), S = state.settings;
    const h0 = SLEEVES.map(s => val.sleeves.find(x => x.s === s).value), cost = val.cost, T = SLEEVES.map(s => S.targets[s] / 100);
    const HZ = [6, 12, 24, 36, 60, 120, 180], by = HZ.map(() => 0), at = HZ.map(() => 0); const firsts = [];
    const depUSD = opt.depositBD / S.bhd; let inProfit5 = 0, inProfit10 = 0;
    for (let p = 0; p < opt.n; p++) {
      const idx = pathIndex(R, opt.months, rand); const h = h0.slice(); let cash = val.cash, paid = cost + val.cash, first = Infinity, totDep = 0;
      const H = h.slice();
      for (let t = 0; t < opt.months; t++) {
        const r = R[idx[t]]; let tot = 0;
        for (let k = 0; k < 4; k++) { h[k] *= 1 + r[k]; H[k] *= 1 + r[k]; tot += H[k]; }
        if (first === Infinity && tot >= cost) first = t + 1;
        for (let j = 0; j < HZ.length; j++) if (t + 1 === HZ[j] && tot >= cost) at[j]++;
        if (depUSD > 0) {
          if (t % 3 === 0) { cash += depUSD; totDep += depUSD; const nav = sum(h) + cash; let kb = 0, gb = -1e9; for (let k = 0; k < 4; k++) { const g = T[k] - h[k] / nav; if (g > gb) { gb = g; kb = k; } } h[kb] += Math.max(cash - 4, 0); cash = 0; }
          if (t + 1 === 60 && sum(h) + cash >= paid + totDep) inProfit5++;
          if (t + 1 === 120 && sum(h) + cash >= paid + totDep) inProfit10++;
        }
      }
      firsts.push(first); for (let j = 0; j < HZ.length; j++) if (first <= HZ[j]) by[j]++;
    }
    const fs = sortNum(firsts), med = pct(fs, 0.5);
    return { scenario: opt.scenario, n: opt.n, pnlPct: val.pnlPct, need: (cost / val.value - 1) * 100, horizons: HZ.map((h, j) => ({ months: h, by: by[j] / opt.n, at: at[j] / opt.n })), medianMonths: isFinite(med) ? med : null, never: firsts.filter(x => !isFinite(x)).length / opt.n, withDeposits: depUSD > 0 ? { y5: inProfit5 / opt.n, y10: inProfit10 / opt.n } : null };
  }

  // ---------- الأهداف ----------
  function goals(state, data, opt) {
    opt = Object.assign({ scenario: 'hist', n: 4000, years: 15, depositBD: 300, goalBD: 50000, seed: 11, infl: 2.4 }, opt || {});
    const val = valuation(state), S = state.settings, R = returnsMatrix(data, opt.scenario), T = SLEEVES.map(s => S.targets[s] / 100);
    function run(dep, n, seed) {
      const rand = rng(seed), months = opt.years * 12, out = [];
      const h0 = val.nav ? SLEEVES.map(s => val.sleeves.find(x => x.s === s).value) : [0, 0, 0, 0];
      for (let p = 0; p < n; p++) {
        const idx = pathIndex(R, months, rand), h = h0.slice(); let cash = val.cash;
        for (let t = 0; t < months; t++) {
          const r = R[idx[t]]; for (let k = 0; k < 4; k++) h[k] *= 1 + r[k];
          if (t % 3 === 0) { cash += dep / S.bhd; const nav = sum(h) + cash || 1; let kb = 0, gb = -1e9; for (let k = 0; k < 4; k++) { const g = T[k] - h[k] / nav; if (g > gb) { gb = g; kb = k; } } h[kb] += Math.max(cash - 4, 0); cash = 0; }
        }
        out.push((sum(h) + cash) * S.bhd);
      }
      return sortNum(out);
    }
    const v = run(opt.depositBD, opt.n, opt.seed), paid = val.nav * S.bhd + opt.depositBD * 4 * opt.years, real = 1 / Math.pow(1 + opt.infl / 100, opt.years);
    let lo = 0, hi = 5000; for (let i = 0; i < 10; i++) { const mid = (lo + hi) / 2, w = run(mid, 1200, opt.seed + 1); if (w.filter(x => x >= opt.goalBD).length / w.length >= 0.8) hi = mid; else lo = mid; }
    let bank = val.nav * S.bhd; for (let q = 0; q < opt.years * 4; q++) bank = bank * Math.pow(1 + (S.bankRate || 5) / 100, 0.25) + opt.depositBD;
    return { p10: pct(v, .1), p50: pct(v, .5), p90: pct(v, .9), real50: pct(v, .5) * real, pGoal: v.filter(x => x >= opt.goalBD).length / v.length, pBelowPaid: v.filter(x => x < paid).length / v.length, paid, depFor80: Math.ceil(hi / 25) * 25, bank, pBeatBank: v.filter(x => x > bank).length / v.length };
  }

  // ---------- المخاطر ----------
  function maxDDsim(data, weights, opt) {
    opt = Object.assign({ scenario: 'hist', n: 4000, years: 15, seed: 3 }, opt || {});
    const R = returnsMatrix(data, opt.scenario), rand = rng(opt.seed), w = SLEEVES.map(s => weights[s] / 100), ws = sum(w) || 1, out = [];
    for (let p = 0; p < opt.n; p++) {
      const idx = pathIndex(R, opt.years * 12, rand); let v = 1, pk = 1, dd = 0;
      for (const i of idx) { let r = 0; for (let k = 0; k < 4; k++) r += w[k] / ws * R[i][k]; v *= 1 + r; if (v > pk) pk = v; dd = Math.min(dd, v / pk - 1); }
      out.push(-dd);
    }
    const s = sortNum(out);
    return { median: pct(s, .5), p90: pct(s, .9), p20: out.filter(x => x > .2).length / out.length, p30: out.filter(x => x > .3).length / out.length, p40: out.filter(x => x > .4).length / out.length };
  }
  function history(data, weights) {
    // مسار تاريخي فعلي بأوزان ثابتة (إعادة توازن شهرية): نزولات >= 10% ومدة رجوعها
    const R = returnsMatrix(data, 'hist'), w = SLEEVES.map(s => weights[s] / 100), ws = sum(w) || 1;
    let v = 1, pk = 1, pkI = 0, inDD = false, trough = 1, tI = 0; const eps = [], curve = [1];
    R.forEach((r, i) => {
      let x = 0; for (let k = 0; k < 4; k++) x += w[k] / ws * r[k]; v *= 1 + x; curve.push(v);
      if (v >= pk) { if (inDD && trough / pk - 1 <= -0.10) eps.push({ start: pkI, trough: tI, end: i + 1, depth: trough / pk - 1 }); pk = v; pkI = i + 1; inDD = false; trough = v; }
      else { inDD = true; if (v < trough) { trough = v; tI = i + 1; } }
    });
    let open = null; if (inDD && trough / pk - 1 <= -0.10) open = { start: pkI, trough: tI, depth: trough / pk - 1, now: v / pk - 1 };
    let worst = 0, p2 = 1; curve.forEach(c => { if (c > p2) p2 = c; worst = Math.min(worst, c / p2 - 1); });
    const geo = Math.pow(v, 12 / R.length) - 1;
    return { episodes: eps, open, worst, geo, curve, perDecade: eps.length / (R.length / 120) };
  }
  function monthLabel(data, i) { const [y, m] = data.first.split('-').map(Number); const d = new Date(y, m - 1 + i - 1, 1); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); }
  function crisis(data, weights, from, to) {
    const [fy, fm] = from.split('-').map(Number), [y0, m0] = data.first.split('-').map(Number), a = (fy - y0) * 12 + (fm - m0);
    const [ty, tm] = to.split('-').map(Number), b = (ty - y0) * 12 + (tm - m0);
    const R = returnsMatrix(data, 'hist'), w = SLEEVES.map(s => weights[s] / 100), ws = sum(w) || 1; let v = 1, low = 1;
    for (let i = Math.max(0, a); i <= Math.min(R.length - 1, b); i++) { let x = 0; for (let k = 0; k < 4; k++) x += w[k] / ws * R[i][k]; v *= 1 + x; low = Math.min(low, v); }
    return { total: v - 1, low: low - 1 };
  }
  function dipFrequency(data, weights, dip) {
    // نسبة فترات 12 شهر تاريخية فيها نزول من القمة بقدر dip أو أكثر
    const R = returnsMatrix(data, 'hist'), w = SLEEVES.map(s => weights[s] / 100), ws = sum(w) || 1; let c = 0, t = 0;
    for (let s = 0; s + 12 <= R.length; s++) { let v = 1, pk = 1, dd = 0; for (let i = s; i < s + 12; i++) { let x = 0; for (let k = 0; k < 4; k++) x += w[k] / ws * R[i][k]; v *= 1 + x; pk = Math.max(pk, v); dd = Math.min(dd, v / pk - 1); } t++; if (dd <= -dip) c++; }
    return c / t;
  }

  // ---------- تخفيف الوزن الزائد بالإيداعات ----------
  function depositsToDilute(val, sleeve, targetW, depositBD, bhd) {
    const x = val.sleeves.find(s => s.s === sleeve); if (!x || x.w <= targetW) return 0;
    const need = x.value / (targetW / 100) - val.nav; return Math.ceil(need / (depositBD / bhd));
  }

  // ---------- قفل تغيير الخطة ----------
  function antiChurn(ans, drawdownPct) {
    const valid = ans.goalChanged || ans.fundBroken || (ans.scheduledReview && ans.writtenDaysAgo >= 7);
    const reasons = [];
    if (ans.goalChanged) reasons.push('تغيّر الهدف أو الأفق أو الدخل');
    if (ans.fundBroken) reasons.push('صندوق انكسر هيكليًا (إغلاق، دمج، رسوم تضاعفت، تغيّر بلد الصندوق أو ضريبته)');
    if (ans.scheduledReview && ans.writtenDaysAgo >= 7) reasons.push('مراجعة مجدولة والتغيير مكتوب قبل 7 أيام أو أكثر');
    const bad = [];
    if (ans.marketMove) bad.push('حركة السوق أو الأخبار');
    if (drawdownPct < 15) bad.push(`النزول الحالي ${drawdownPct.toFixed(1)}% أقل من 15%`);
    if (ans.betterIdea) bad.push('"فكرة أحسن" أو خطة من السوشال ميديا');
    return { allowed: !!valid, reasons, bad };
  }

  // ---------- دفتر التداول الورقي (بوابة الأسهم الفردية) ----------
  function journalStats(trades, benchmarkPct) {
    const done = trades.filter(t => t.exit > 0 && t.entry > 0);
    const rets = done.map(t => (t.side === 'short' ? (t.entry / t.exit - 1) : (t.exit / t.entry - 1)) * 100 - (t.feePct || 0));
    let eq = 100, pk = 100, dd = 0; rets.forEach(r => { eq *= 1 + r / 100; pk = Math.max(pk, eq); dd = Math.min(dd, eq / pk - 1); });
    const dates = trades.map(t => t.date).filter(Boolean).sort(), months = dates.length ? (new Date(dates[dates.length - 1]) - new Date(dates[0])) / (30.44 * 864e5) : 0;
    const exp = rets.length ? mean(rets) : 0, adh = trades.length ? trades.filter(t => t.followed).length / trades.length : 0, total = eq - 100;
    const gate = [
      { ok: months >= 12, txt: `12 شهر على الأقل (الحالي ${months.toFixed(1)})` },
      { ok: done.length >= 50, txt: `50 صفقة على الأقل (الحالي ${done.length})` },
      { ok: benchmarkPct != null && total > benchmarkPct, txt: `يتفوق على EQQQ بعد الرسوم (${total.toFixed(1)}% مقابل ${benchmarkPct == null ? '؟' : benchmarkPct + '%'})` },
      { ok: exp > 0, txt: `متوسط الربح لكل صفقة موجب (${exp.toFixed(2)}%)` },
      { ok: dd >= -0.20, txt: `أكبر نزول ≤ 20% (الحالي ${(-dd * 100).toFixed(1)}%)` },
      { ok: adh >= 0.9, txt: `الالتزام بالقواعد ≥ 90% (الحالي ${(adh * 100).toFixed(0)}%)` }
    ];
    return { n: done.length, months, winRate: rets.length ? rets.filter(r => r > 0).length / rets.length : 0, expectancy: exp, total, maxDD: -dd, adherence: adh, gate, pass: gate.every(g => g.ok) };
  }

  // ---------- المعايرة: هل توقعات التطبيق نفسه صحيحة؟ ----------
  function calibration(snaps) {
    // كل لقطة تحفظ احتمال "الرجوع لرأس المال خلال 12 شهر". بعد 12 شهر نقارن بالواقع.
    const rows = [];
    snaps.forEach((s, i) => {
      if (s.p12 == null || !(s.cost > 0)) return; const due = new Date(s.date); due.setMonth(due.getMonth() + 12);
      const later = snaps.slice(i + 1).filter(x => new Date(x.date) <= due);
      if (new Date(snaps[snaps.length - 1].date) < due) { rows.push({ date: s.date, p: s.p12, result: null }); return; }
      const hit = later.some(x => x.value >= x.cost) || s.value >= s.cost; rows.push({ date: s.date, p: s.p12, result: hit });
    });
    const scored = rows.filter(r => r.result !== null);
    return { rows, n: scored.length, expected: scored.length ? mean(scored.map(r => r.p)) : null, actual: scored.length ? scored.filter(r => r.result).length / scored.length : null, brier: scored.length ? mean(scored.map(r => (r.p - (r.result ? 1 : 0)) ** 2)) : null };
  }

  // ---------- الدخل الشهري (دراسة JEPI/JEPQ) ----------
  function incomeTable(amountBD, fixedRate, bhd) {
    const usd = amountBD / bhd, m = x => amountBD * x / 100 / 12;
    return [
      { k: 'سند خزانة أمريكي 10 سنوات', y: 5.12, inc: m(5.12), principal: 'يرجع كامل عند الاستحقاق', note: 'يدفع كل 6 شهور؛ 6 سندات متدرجة = دخل شهري. الإعفاء الضريبي بنموذج W-8BEN (تأكد منه)' },
      { k: 'وديعة بنك بحريني (متوسط)', y: 2.0, inc: m(2.0), principal: 'يرجع كامل', note: 'متوسط السوق ~2% (CEIC، مارس 2025)؛ اسأل بنكك عن سعره' },
      { k: `وديعة بسعرك (${fixedRate}%)`, y: fixedRate, inc: m(fixedRate), principal: 'يرجع كامل', note: 'السعر اللي تدخله أنت' },
      { k: 'JEPI أوروبي (LSE)', y: 7.4, inc: m(7.4), principal: 'غير مضمون', note: 'احتمال السعر ≥ الشراء بعد 10 سنوات: 0.38 / 0.22 / 0.10' },
      { k: 'JEPQ أوروبي (LSE)', y: 12.0, inc: m(12.0), principal: 'غير مضمون', note: 'نفس الاحتمالات تقريبًا؛ تركيز تقنية 58%' },
      { k: 'JEPI/JEPQ الأمريكي بعد ضريبة 30%', y: 6.9, inc: m(6.9), principal: 'غير مضمون', note: 'ضريبة 30% على كل توزيع + ضريبة تركات فوق 60 ألف دولار' }
    ].map(r => Object.assign(r, { usd }));
  }

  root.IIS = { SLEEVES, NAME, rng, valuation, attribution, commission, depositPlan, breakeven, goals, maxDDsim, history, crisis, dipFrequency, depositsToDilute, antiChurn, journalStats, calibration, incomeTable, geoAnnual, bandOf, daysSince, stale, monthLabel, returnsMatrix };
})(typeof window !== 'undefined' ? window : globalThis);
