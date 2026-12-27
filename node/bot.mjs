// Quiet Harbor Perps — live crypto perpetuals bot for predicted-perps-week-01.
// Paper markets on https://api.predicted.gg; agent key only from CT_API_KEY
// in the local environment, never committed. Every race order is tagged
// client_order_id = mf1.<commit8>.<n> with a persisted counter.
//
// Race window 2026-12-26T23:48:00Z .. 2027-01-02T23:48:00Z, scored by
// annualized MPPM(gamma=10) over UTC daily splits, which taxes variance
// hard. Strategy, deliberately small and steady:
//   * BTC/ETH/SOL USD perps only (asset_class crypto, *-PERP.HYPERLIQUID).
//   * Trend score from public Hyperliquid hourly candles:
//     24h return + 0.5 * 6h return, tanh-squashed, divided by 24h
//     realised volatility, normalised to a gross cap (30% of equity,
//     18% when underwater, 15% after +3% profit lock), 16% per asset.
//     Effective leverage stays far below the 5x cap; one order never
//     opens/adds more than 20% of equity (gate allows 25%).
//   * Rebalance every 4 hours, only when the delta is at least $350,
//     so fees/churn stay small while fills accumulate well past 10.
//   * Funding guard: halve a target when hourly funding runs strongly
//     against the position direction.
//   * Risk brakes: flatten for the rest of the UTC day after a 1.2%
//     intraday drawdown; flatten and halt permanently below $97,000;
//     flatten everything from 2 hours before the deadline.
//   * Restart-safe: order counter, last rebalance, day-start equity,
//     peak equity and halt flags persist in the state file. A separate
//     supervisor (node/supervisor.mjs) restarts this process if it dies.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const BASE = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const HL = 'https://api.hyperliquid.xyz/info';
const KEY = process.env.CT_API_KEY;
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const STATE_FILE = process.env.BOT_STATE_FILE || new URL('./bot-state.json', import.meta.url).pathname;
const DEADLINE_MS = Date.parse('2027-01-02T23:48:00Z');
const FLATTEN_FROM_MS = DEADLINE_MS - 2 * 3600_000;
const ASSETS = [
  { coin: 'BTC', symbol: 'BTC-PERP.HYPERLIQUID', qtyInc: 0.00001, qtyDecimals: 5 },
  { coin: 'ETH', symbol: 'ETH-PERP.HYPERLIQUID', qtyInc: 0.0001, qtyDecimals: 4 },
  { coin: 'SOL', symbol: 'SOL-PERP.HYPERLIQUID', qtyInc: 0.01, qtyDecimals: 2 },
];
const REBALANCE_MS = 4 * 3600_000;
const MIN_DELTA_USD = 350;
const PER_ASSET_CAP = 0.16;
const DAY_DRAWDOWN_LIMIT = 0.012;
const HARD_FLOOR_EQUITY = 97000;

if (!KEY) { console.error('CT_API_KEY is required (local environment only)'); process.exit(1); }
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) { console.error('RACE_COMMIT8 must be 8 hex chars'); process.exit(1); }

function log(event, fields = {}) {
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...fields }));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round2 = (x) => Number(x.toFixed(2));

function loadState() {
  if (existsSync(STATE_FILE)) {
    try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { /* fresh below */ }
  }
  return { seq: 0, orders: [], lastRebalanceAt: null, dayKey: null, dayStartEquity: null, peakEquity: null, halted: false, flatForDay: null, done: false };
}
function saveState(state) { writeFileSync(STATE_FILE, JSON.stringify(state, null, 2)); }

async function api(method, path, body, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(BASE + path, {
        method,
        headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', accept: 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let data; try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 300) }; }
      if (!res.ok) throw new Error(`HTTP ${res.status} ${method} ${path}: ${text.slice(0, 300)}`);
      return data;
    } catch (err) {
      lastErr = err;
      if (method !== 'GET') throw err; // never blind-retry an order POST
      await sleep(2000 * (i + 1));
    }
  }
  throw lastErr;
}

async function hl(body) {
  const res = await fetch(HL, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`hyperliquid HTTP ${res.status}`);
  return res.json();
}

async function marketData() {
  const mids = await hl({ type: 'allMids' });
  const meta = await hl({ type: 'metaAndAssetCtxs' });
  const universe = meta[0].universe;
  const out = {};
  for (const a of ASSETS) {
    const idx = universe.findIndex((u) => u.name === a.coin);
    const ctx = idx >= 0 ? meta[1][idx] : {};
    const end = Date.now();
    const candles = await hl({
      type: 'candleSnapshot',
      req: { coin: a.coin, interval: '1h', startTime: end - 96 * 3600_000, endTime: end },
    });
    const closes = (Array.isArray(candles) ? candles : []).map((c) => Number(c.c)).filter((v) => v > 0);
    if (closes.length < 30) throw new Error(`thin candles for ${a.coin}: ${closes.length}`);
    const last = closes[closes.length - 1];
    const ret = (hours) => last / closes[Math.max(0, closes.length - 1 - hours)] - 1;
    const hourly = [];
    for (let i = Math.max(1, closes.length - 24); i < closes.length; i++) {
      hourly.push(Math.log(closes[i] / closes[i - 1]));
    }
    const mean = hourly.reduce((s, v) => s + v, 0) / hourly.length;
    const sd = Math.sqrt(hourly.reduce((s, v) => s + (v - mean) ** 2, 0) / hourly.length);
    out[a.coin] = {
      price: Number(mids[a.coin]) || last,
      funding: Number(ctx.funding) || 0,
      ret24: ret(24), ret6: ret(6),
      vol24: Math.max(sd * Math.sqrt(24), 0.004),
      score: ret(24) + 0.5 * ret(6),
    };
    await sleep(300);
  }
  return out;
}

function targetWeights(md, gross) {
  const raw = {};
  let total = 0;
  for (const a of ASSETS) {
    const m = md[a.coin];
    let w = Math.tanh(m.score / 0.02) / (m.vol24 * 50);
    // Funding guard: paying >0.05%/hour against the position halves it.
    if (Math.sign(w) !== 0 && Math.sign(m.funding) === Math.sign(w) && Math.abs(m.funding) > 0.0005) w *= 0.5;
    raw[a.coin] = w;
    total += Math.abs(w);
  }
  const weights = {};
  if (total === 0 || ASSETS.every((a) => Math.abs(md[a.coin].score) < 0.002)) {
    for (const a of ASSETS) weights[a.coin] = 0;
    return weights;
  }
  for (const a of ASSETS) {
    weights[a.coin] = Math.max(-PER_ASSET_CAP, Math.min(PER_ASSET_CAP, (raw[a.coin] / total) * gross));
  }
  return weights;
}

async function placeOrder(state, asset, side, qty) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  const body = {
    client_order_id: clientOrderId, symbol: asset.symbol, asset_class: 'crypto',
    side, type: 'market', qty: qty.toFixed(asset.qtyDecimals), time_in_force: 'gtc',
  };
  saveState(state); // persist counter before sending: ids never reused
  try {
    const accepted = await api('POST', '/v1/orders', body, 1);
    const record = {
      clientOrderId, symbol: asset.symbol, side, qty: body.qty,
      orderId: accepted.order?.id, status: accepted.order?.status, at: new Date().toISOString(),
    };
    state.orders.push(record); saveState(state);
    log('order', record);
    return accepted;
  } catch (err) {
    log('order_failed', { clientOrderId, symbol: asset.symbol, side, qty: body.qty, error: String(err.message || err) });
    return null;
  }
}

function qtyFor(asset, notionalUsd, price) {
  const raw = Math.abs(notionalUsd) / price;
  const stepped = Math.floor(raw / asset.qtyInc) * asset.qtyInc;
  return Number(stepped.toFixed(asset.qtyDecimals));
}

async function currentPositions(md) {
  const posList = await api('GET', '/v1/positions');
  const items = posList.items || [];
  const bySymbol = {};
  for (const p of items) {
    const asset = ASSETS.find((a) => a.symbol === p.symbol);
    if (!asset) continue;
    const qty = Number(p.qty ?? p.quantity ?? 0);
    bySymbol[p.symbol] = { qty, notional: qty * md[asset.coin].price, raw: p };
  }
  log('positions', {
    items: items.map((p) => ({
      symbol: p.symbol, qty: p.qty ?? p.quantity ?? null,
      market_value: p.market_value ?? p.marketValue ?? null,
      unrealized_pnl: p.unrealized_pnl ?? p.unrealizedPnl ?? null,
    })),
  });
  return bySymbol;
}

async function fillsSoFar() {
  try {
    const fills = await api('GET', '/v1/fills?limit=200');
    const items = fills.items || fills.fills || [];
    const perps = items.filter((f) => String(f.symbol || '').includes('-PERP.'));
    return { perpFills: perps.length, totalFills: items.length };
  } catch (err) {
    log('fills_check_failed', { error: String(err.message || err) });
    return null;
  }
}

async function flatten(state, reason) {
  const md = await marketData();
  const positions = await currentPositions(md);
  log('flatten', { reason });
  for (const asset of ASSETS) {
    const pos = positions[asset.symbol];
    if (!pos || Math.abs(pos.qty) < asset.qtyInc) continue;
    const qty = Number(Math.abs(pos.qty).toFixed(asset.qtyDecimals));
    await placeOrder(state, asset, pos.qty > 0 ? 'sell' : 'buy', qty);
    await sleep(1200);
  }
  await sleep(4000);
  const after = await currentPositions(md);
  const left = ASSETS.filter((a) => Math.abs(after[a.symbol]?.qty || 0) >= a.qtyInc).length;
  const account = await api('GET', '/v1/account');
  log('flatten_done', { reason, positionsLeft: left, equity: account.equity, fills: await fillsSoFar() });
  return left;
}

async function rebalance(state, equity) {
  const md = await marketData();
  const gross = equity > 103000 ? 0.15 : equity < 99000 ? 0.18 : 0.30;
  const weights = targetWeights(md, gross);
  const positions = await currentPositions(md);
  log('plan', {
    equity: round2(equity), gross, weights,
    market: Object.fromEntries(ASSETS.map((a) => [a.coin, {
      price: md[a.coin].price, ret24: round2(md[a.coin].ret24 * 100) / 100,
      score: Number(md[a.coin].score.toFixed(4)), vol24: Number(md[a.coin].vol24.toFixed(4)),
      funding: md[a.coin].funding,
    }])),
  });
  const maxOrderUsd = equity * 0.20;
  for (const asset of ASSETS) {
    const targetUsd = weights[asset.coin] * equity;
    const currentUsd = positions[asset.symbol]?.notional || 0;
    let delta = targetUsd - currentUsd;
    if (Math.abs(delta) < MIN_DELTA_USD) {
      log('skip_small_delta', { symbol: asset.symbol, deltaUsd: round2(delta), targetUsd: round2(targetUsd) });
      continue;
    }
    if (Math.abs(delta) > maxOrderUsd) delta = Math.sign(delta) * maxOrderUsd;
    const qty = qtyFor(asset, delta, md[asset.coin].price);
    if (qty < asset.qtyInc) continue;
    await placeOrder(state, asset, delta > 0 ? 'buy' : 'sell', qty);
    await sleep(1200);
  }
  state.lastRebalanceAt = new Date().toISOString();
  saveState(state);
  const account = await api('GET', '/v1/account');
  log('rebalance_done', { equity: account.equity, fills: await fillsSoFar(), orders: state.orders.length });
}

async function main() {
  const state = loadState();
  log('start', { commit8: COMMIT8, stateFile: STATE_FILE, resumedSeq: state.seq, halted: state.halted, done: state.done });
  if (state.done) { log('already_done'); return; }
  for (;;) {
    const now = Date.now();
    try {
      const account = await api('GET', '/v1/account');
      const equity = Number(account.equity);
      const dayKey = new Date().toISOString().slice(0, 10);
      if (state.dayKey !== dayKey) {
        state.dayKey = dayKey; state.dayStartEquity = equity;
        if (state.flatForDay && state.flatForDay !== dayKey) state.flatForDay = null;
        saveState(state);
        log('day_start', { dayKey, equity: round2(equity) });
      }
      state.peakEquity = Math.max(state.peakEquity || equity, equity);
      saveState(state);
      log('heartbeat', {
        equity: round2(equity), dayStartEquity: state.dayStartEquity,
        peakEquity: round2(state.peakEquity), halted: state.halted,
        flatForDay: state.flatForDay, lastRebalanceAt: state.lastRebalanceAt,
        hoursToDeadline: Number(((DEADLINE_MS - now) / 3600_000).toFixed(2)),
      });

      if (now >= FLATTEN_FROM_MS) {
        await flatten(state, 'deadline_flatten');
        const final = await api('GET', '/v1/account');
        state.done = true; saveState(state);
        log('all_done', { equity: final.equity, cash: final.cash, fills: await fillsSoFar(), orders: state.orders.length });
        return;
      }
      if (!state.halted && equity <= HARD_FLOOR_EQUITY) {
        state.halted = true; saveState(state);
        log('hard_floor_halt', { equity: round2(equity) });
        await flatten(state, 'hard_floor');
      } else if (!state.halted && state.flatForDay !== dayKey
        && state.dayStartEquity && equity < state.dayStartEquity * (1 - DAY_DRAWDOWN_LIMIT)) {
        state.flatForDay = dayKey; saveState(state);
        log('day_drawdown_brake', { equity: round2(equity), dayStartEquity: state.dayStartEquity });
        await flatten(state, 'day_drawdown');
      } else if (!state.halted && state.flatForDay !== dayKey) {
        const due = !state.lastRebalanceAt || now - Date.parse(state.lastRebalanceAt) >= REBALANCE_MS;
        if (due) await rebalance(state, equity);
      }
    } catch (err) {
      log('loop_error', { error: String(err.message || err) });
    }
    await sleep(5 * 60_000);
  }
}

main().catch((err) => { log('fatal', { error: String(err.message || err) }); process.exit(1); });
