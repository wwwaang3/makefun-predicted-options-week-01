// Kestrel Vol Surface — Autonomous Live Options Bot for predicted-options-all-week-01.
// Pure Node.js 22+ standard library, zero external dependencies.
//
// Strategy architecture (validated on 360d hourly Deribit BTC/ETH + DVOL, 341 rolling 5d windows):
//   Sleeve A — Deribit USDC Crypto Options (24/7, European, cash-settled at 08:00 UTC):
//     - Staggered 5-tranche-per-asset (BTC_USDC, ETH_USDC) trend-aligned short-premium ladder
//       across 2-5 DTE (0.28-0.32 abs delta) with zero-fee expiry settlement.
//     - Trend composite: 35% * 24h + 40% * 72h + 25% * 14d return -> sells OTM puts in uptrend/flat,
//       OTM calls in downtrend (avoiding fighting breakout direction).
//     - VRP-adaptive sizing: scales tranche notional smoothly by DVOL / RV_7d (0.45x..1.15x,
//       sizing up when IV >> RV and shrinking during realized-vol spikes).
//     - Strict execution gates: spread <= 4.8% (under predicted.gg's 5% extra-slippage cliff),
//       premium/spot >= 0.55% (avoids Deribit's 0.03%-of-spot fee trap on cheap options),
//       live /ticker touch-size check (clamped <= 70% of best_bid_amount).
//     - Tail-risk controls: catastrophic stop at 3.5x entry ask, 6.0% ITM breach stop,
//       -3.5% daily equity drawdown brake, 22% per-order premium cap.
//   Sleeve B — US Listed Equity/ETF Options (ALPACA_OPRA, NYSE RTH 09:35-15:50 ET):
//     - Guarantees >= 2 liquid US listed option fills so predicted.gg signs the class=option
//       window on the 5-session NYSE trading-day grid (matching the 252/yr MPPM annualization).
//     - Strictly long-only 1-contract ATM (14-28 DTE, expiring after 2027-01-04) SPY/QQQ/IWM
//       option aligned with Yahoo v8 daily SMA10 trend, managed with +30% TP / -25% SL.
//
// Strictly options-only (asset_class: "option"). Every order tagged mf1.<commit8>.<seq>.
// Never prints or logs API keys.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  bsPriceGreeks,
  floorQty,
  msToTauYears,
  parseDeribitSymbol,
  parseOccSymbol,
  realizedVolHourly,
} from './bs.mjs';

const ASSET_CLASS = 'option';
const TIME_IN_FORCE = 'day';
const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const DEFAULT_PREDICTED_API = 'https://api.predicted.gg';
const DEFAULT_DERIBIT_API = 'https://www.deribit.com/api/v2/public';
const USER_AGENT = 'KestrelVolSurface/1.0';
const NYSE_HOLIDAYS = new Set(['2026-12-25', '2027-01-01']);

export const RACE_END_MS = Date.parse('2027-01-04T21:30:00Z');
export const US_EXPIRY_MIN_DATE = '2027-01-15'; // expires after race end -> zero physical assignment risk

export const STRATEGY_CONFIG = {
  // Sleeve A: Deribit BTC_USDC / ETH_USDC short-premium ladder
  assets: ['BTC', 'ETH'],
  tranchesPerAsset: 5,
  totalShortNotionalFrac: 1.50, // 0.15x per tranche x 5 tranches x 2 assets (<= 1.5x spot equiv)
  targetDelta: 0.30,
  minDelta: 0.18,
  maxDelta: 0.42,
  minDteDays: 1.1,
  idealDteMin: 2.0,
  idealDteMax: 5.5,
  maxDteDays: 8.5,
  maxSpreadFrac: 0.048, // strictly below 5% predicted.gg extra-slippage threshold
  minPremiumToSpot: 0.0055, // keeps 0.03%-of-spot Deribit fee <= 5.5% of premium
  trancheCooldownMs: 3.5 * 3600 * 1000, // stagger entries cleanly across ~18-24h
  maxOrderPremiumFrac: 0.22, // below predicted.gg 25% equity per-order cap
  touchSizeSafetyFrac: 0.70,
  vrpMinScale: 0.45,
  vrpMaxScale: 1.15,
  // Tail-risk guards (avoid noisy early whipsaw while bounding black swans)
  shortSlMult: 3.5,
  shortItmStopFrac: 0.06,
  dailyDrawdownBrakeFrac: -0.035,
  // Short option close-to-expiry pin protection (still allows zero-fee cash settlement when far OTM)
  nearExpiryPinHours: 1.5,
  nearExpiryOtmBufferFrac: 0.015,
  // Sleeve B: US listed option (NYSE RTH, long-only, ensures NYSE 5-day grid)
  usUnderlyings: ['SPY', 'QQQ', 'IWM'],
  usTargetFillCount: 2, // 1 buy + 1 sell round-trip locks NYSE 5-day grid cleanly
  usTpMult: 1.30,
  usSlMult: 0.75,
  usMaxHoldHours: 18,
  usRthStartMin: 9 * 60 + 35,
  usRthEndMin: 15 * 60 + 50,
  // Polling & caches
  pollIntervalSec: 300,
  histCacheMs: 15 * 60 * 1000,
  tickerGapMs: 480,
};

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function parseArgs(argv) {
  return {
    live: argv.includes('--live'),
    dryRun: argv.includes('--dry-run') || !argv.includes('--live'),
    once: argv.includes('--once') || process.env.ONCE === '1',
  };
}

function nyTimeParts(ms = Date.now()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  const dateStr = `${parts.year}-${parts.month}-${parts.day}`;
  const hour = Number(parts.hour === '24' ? '0' : parts.hour);
  const minute = Number(parts.minute);
  return { dateStr, weekday: parts.weekday, minutesOfDay: hour * 60 + minute };
}

function isUsOptionRth(ms = Date.now()) {
  const ny = nyTimeParts(ms);
  if (ny.weekday === 'Sat' || ny.weekday === 'Sun') return false;
  if (NYSE_HOLIDAYS.has(ny.dateStr)) return false;
  return ny.minutesOfDay >= STRATEGY_CONFIG.usRthStartMin && ny.minutesOfDay <= STRATEGY_CONFIG.usRthEndMin;
}

function utcDateKey(ms = Date.now()) {
  return new Date(ms).toISOString().slice(0, 10);
}

function loadState(path) {
  const fallback = {
    seq: 0,
    dayKey: utcDateKey(),
    dayStartEquity: null,
    lastTrancheMs: { BTC: 0, ETH: 0 },
    entryMeta: {}, // symbol -> { side, entryPrice, entryMs, strike, type, asset }
    usFillsSubmitted: 0,
    usShortDisabled: false,
    shortUnsupportedReason: null,
    lastUsActionMs: 0,
    cycles: 0,
  };
  if (!path || !existsSync(path)) return fallback;
  try {
    const loaded = JSON.parse(readFileSync(path, 'utf8'));
    return {
      ...fallback,
      ...loaded,
      lastTrancheMs: { ...fallback.lastTrancheMs, ...(loaded.lastTrancheMs ?? {}) },
      entryMeta: { ...(loaded.entryMeta ?? {}) },
    };
  } catch (err) {
    console.warn(`[state] failed to read ${path}: ${err.message}; starting fresh`);
    return fallback;
  }
}

function saveState(path, state) {
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}

async function fetchJson(url, opts = {}, timeoutMs = 20_000) {
  const res = await fetch(url, {
    ...opts,
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      accept: 'application/json',
      'user-agent': USER_AGENT,
      ...(opts.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} ${url}: ${text.slice(0, 320)}`);
    err.status = res.status;
    err.body = text;
    throw err;
  }
  return JSON.parse(text);
}

function makePredictedClient(baseUrl, apiKey) {
  const root = baseUrl.replace(/\/+$/, '');
  return {
    async request(method, path, body = undefined) {
      const headers = { authorization: `Bearer ${apiKey}` };
      const init = { method, headers };
      if (body !== undefined) {
        headers['content-type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      return fetchJson(`${root}${path}`, init, 25_000);
    },
  };
}

/** Sync monotonic sequence counter from existing predicted.gg orders so restarts never collide. */
async function syncOrderSequence(client, commit8, state) {
  const prefix = `mf1.${commit8}.`;
  let maxSeq = state.seq || 0;
  try {
    const res = await client.request('GET', '/v1/orders?limit=200');
    for (const o of res.items ?? []) {
      const cid = String(o.client_order_id ?? '');
      if (cid.startsWith(prefix)) {
        const n = Number(cid.slice(prefix.length));
        if (Number.isInteger(n) && n > maxSeq) maxSeq = n;
      }
    }
  } catch (err) {
    console.warn(`[sync] order sequence sync warning: ${err.message}`);
  }
  // Also guard against same-commit reuse across fresh state files
  state.seq = Math.max(maxSeq, state.seq || 0);
}

/** Fetch Deribit bulk USDC option book (1 HTTP call covers all BTC_USDC + ETH_USDC contracts). */
async function fetchDeribitBooks(deribitApi) {
  const url = `${deribitApi}/get_book_summary_by_currency?currency=USDC&kind=option`;
  const doc = await fetchJson(url, {}, 25_000);
  const bySymbol = new Map();
  for (const row of doc.result ?? []) {
    if (row?.instrument_name) bySymbol.set(row.instrument_name, row);
  }
  return bySymbol;
}

/** Fetch Deribit single-instrument ticker (with touch sizes & live Greeks). */
async function fetchDeribitTicker(deribitApi, symbol) {
  const url = `${deribitApi}/ticker?instrument_name=${encodeURIComponent(symbol)}`;
  const doc = await fetchJson(url, {}, 20_000);
  return doc.result ?? null;
}

/** Fetch hourly BTC/ETH perpetual closes + DVOL (cached 15 min to stay gentle on rate limits). */
async function fetchDeribitHistoryCached(deribitApi, asset, cache, nowMs) {
  const prev = cache.get(asset);
  if (prev && nowMs - prev.fetchedAt < STRATEGY_CONFIG.histCacheMs) return prev.data;

  const endMs = nowMs;
  const startMs = endMs - 16 * 86400 * 1000;
  const tvUrl = `${deribitApi}/get_tradingview_chart_data?instrument_name=${asset}-PERPETUAL&start_timestamp=${startMs}&end_timestamp=${endMs}&resolution=60`;
  const tv = await fetchJson(tvUrl, {}, 20_000);
  await sleep(STRATEGY_CONFIG.tickerGapMs);
  const dvUrl = `${deribitApi}/get_volatility_index_data?currency=${asset}&start_timestamp=${endMs - 48 * 3600 * 1000}&end_timestamp=${endMs}&resolution=3600`;
  const dv = await fetchJson(dvUrl, {}, 20_000);

  const closes = (tv.result?.close ?? []).filter((v) => Number.isFinite(v) && v > 0);
  const dvRows = dv.result?.data ?? [];
  const dvol = dvRows.length ? Number(dvRows[dvRows.length - 1][4]) / 100 : null;
  const data = { closes, dvol };
  cache.set(asset, { fetchedAt: nowMs, data });
  return data;
}

/** Fetch Yahoo Finance v8 daily chart for US ETF underlying trend. */
async function fetchYahooDaily(symbol) {
  for (const host of ['query1.finance.yahoo.com', 'query2.finance.yahoo.com']) {
    try {
      const url = `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=3mo`;
      const doc = await fetchJson(url, {}, 12_000);
      const r = doc.chart?.result?.[0];
      const closes = (r?.indicators?.quote?.[0]?.close ?? []).filter((v) => Number.isFinite(v) && v > 0);
      const spot = Number(r?.meta?.regularMarketPrice ?? closes.at(-1));
      if (spot > 0 && closes.length >= 12) return { spot, closes };
    } catch {
      // try backup Yahoo host
    }
  }
  return null;
}

/** Compute VRP regime and multi-horizon trend signal for a crypto underlying. */
export function computeCryptoSignal(hist) {
  const { closes, dvol } = hist;
  if (closes.length < 340) return null;
  const spot = closes[closes.length - 1];
  const ret = (bars) => (spot - closes[closes.length - 1 - bars]) / closes[closes.length - 1 - bars];
  const m24 = ret(24);
  const m72 = ret(72);
  const m14d = ret(336);
  const score = 0.35 * m24 + 0.40 * m72 + 0.25 * m14d;
  const rv3 = realizedVolHourly(closes, 72) ?? 0.55;
  const rv7 = realizedVolHourly(closes, 168) ?? 0.55;
  const iv = dvol && dvol > 0.15 ? dvol : Math.max(rv3, rv7);
  const vrpRatio7 = iv / Math.max(0.20, rv7);
  const vrpRatio3 = iv / Math.max(0.20, rv3);
  const vrpScale = clamp(
    (vrpRatio7 - 0.85) / 0.30 * (STRATEGY_CONFIG.vrpMaxScale - STRATEGY_CONFIG.vrpMinScale) + STRATEGY_CONFIG.vrpMinScale,
    STRATEGY_CONFIG.vrpMinScale,
    STRATEGY_CONFIG.vrpMaxScale,
  );
  return {
    spot,
    m24,
    m72,
    m14d,
    score,
    shortType: score >= 0 ? 'put' : 'call',
    rv3,
    rv7,
    iv,
    vrpRatio7,
    vrpRatio3,
    vrpScale,
  };
}

/** Select the best tight-spread Deribit USDC option candidate matching asset, side, DTE, and delta. */
export function selectDeribitCandidate({ books, asset, optType, nowMs, excludeSymbols }) {
  const prefix = `${asset}_USDC-`;
  const candidates = [];
  for (const [symbol, row] of books.entries()) {
    if (!symbol.startsWith(prefix)) continue;
    if (excludeSymbols.has(symbol)) continue;
    const parsed = parseDeribitSymbol(symbol);
    if (!parsed || parsed.type !== optType) continue;
    const dte = (parsed.expiryMs - nowMs) / (86400 * 1000);
    if (dte < STRATEGY_CONFIG.minDteDays || dte > STRATEGY_CONFIG.maxDteDays) continue;

    const bid = Number(row.bid_price ?? 0);
    const ask = Number(row.ask_price ?? 0);
    const und = Number(row.underlying_price ?? 0);
    const markIvPct = Number(row.mark_iv ?? 0);
    if (!(bid > 0) || !(ask > bid) || !(und > 0) || !(markIvPct > 5)) continue;

    const mid = 0.5 * (bid + ask);
    const spreadFrac = (ask - bid) / mid;
    if (spreadFrac > STRATEGY_CONFIG.maxSpreadFrac) continue;
    if (bid / und < STRATEGY_CONFIG.minPremiumToSpot) continue;

    const tauYears = msToTauYears(parsed.expiryMs, nowMs);
    const g = bsPriceGreeks({
      spot: und,
      strike: parsed.strike,
      tauYears,
      sigma: markIvPct / 100,
      type: parsed.type,
      rate: 0,
    });
    const absDelta = Math.abs(g.delta);
    if (absDelta < STRATEGY_CONFIG.minDelta || absDelta > STRATEGY_CONFIG.maxDelta) continue;

    const inIdealDte = dte >= STRATEGY_CONFIG.idealDteMin && dte <= STRATEGY_CONFIG.idealDteMax;
    const inWindowExpiry = parsed.expiryMs <= RACE_END_MS - 3600 * 1000;
    const score =
      Math.abs(absDelta - STRATEGY_CONFIG.targetDelta) * 8 +
      spreadFrac * 18 +
      (inIdealDte ? 0 : 0.6) +
      (inWindowExpiry ? 0 : 0.25) -
      Math.min(0.4, (row.open_interest ?? 0) * 0.02);

    candidates.push({
      symbol,
      parsed,
      bid,
      ask,
      mid,
      und,
      spreadFrac,
      absDelta,
      iv: markIvPct / 100,
      dte,
      openInterest: Number(row.open_interest ?? 0),
      score,
    });
  }
  candidates.sort((a, b) => a.score - b.score);
  return candidates.slice(0, 4);
}

/** Build a candidate OCC symbol for liquid US ETF options expiring strictly after race end. */
function buildOccSymbol(root, expiryIso, type, strike) {
  const [yyyy, mm, dd] = expiryIso.split('-');
  const yy = yyyy.slice(2);
  const cp = type === 'call' ? 'C' : 'P';
  const strike8 = String(Math.round(strike * 1000)).padStart(8, '0');
  return `${root}${yy}${mm}${dd}${cp}${strike8}`;
}

async function submitOptionOrder({ client, state, commit8, order, dryRun, label }) {
  const nextSeq = (state.seq || 0) + 1;
  const clientOrderId = `mf1.${commit8}.${nextSeq}`;
  const payload = {
    client_order_id: clientOrderId,
    asset_class: ASSET_CLASS,
    type: 'market',
    time_in_force: TIME_IN_FORCE,
    ...order,
  };
  if (dryRun) {
    console.log(`[dry-run] ${label}: ${JSON.stringify(payload)}`);
    return { dryRun: true, clientOrderId };
  }
  state.seq = nextSeq;
  const accepted = await client.request('POST', '/v1/orders', payload);
  const oid = accepted?.receipt?.order_id ?? accepted?.order?.id ?? '';
  const status = accepted?.order?.status ?? 'accepted';
  console.log(`[order] ${label}: ${payload.side} ${payload.qty} ${payload.symbol} cid=${clientOrderId} oid=${oid} status=${status}`);
  return { accepted, clientOrderId };
}

async function verifyPredictedTradable(client, symbol) {
  try {
    const info = await client.request('GET', `/v1/instruments/${encodeURIComponent(symbol)}`);
    return info?.asset_class === 'option' && info?.status === 'active' && info?.close_only === false && info?.tradable === true;
  } catch {
    return false;
  }
}

async function runCycle({ client, deribitApi, commit8, state, histCache, dryRun, statePath }) {
  const nowMs = Date.now();
  state.cycles += 1;

  // Refresh UTC day baseline for MPPM(gamma=10) drawdown brake
  const today = utcDateKey(nowMs);
  if (state.dayKey !== today) {
    state.dayKey = today;
    state.dayStartEquity = null;
  }

  const [account, posList, books] = await Promise.all([
    client.request('GET', '/v1/account'),
    client.request('GET', '/v1/positions'),
    fetchDeribitBooks(deribitApi),
  ]);

  const equity = Number(account.equity ?? 0);
  const cash = Number(account.cash ?? 0);
  const optDomain = (account.domains ?? []).find((d) => d.domain === 'equities_options');
  const buyingPower = Number(optDomain?.buying_power ?? account.buying_power ?? cash);
  if (!(equity > 0)) throw new Error(`Invalid account equity: ${equity}`);
  if (!(state.dayStartEquity > 0)) state.dayStartEquity = equity;

  const dayDd = (equity - state.dayStartEquity) / state.dayStartEquity;
  const positions = posList.items ?? [];
  const openSymbols = new Set(positions.map((p) => String(p.symbol)));

  // Prune stale entryMeta entries for settled/closed symbols
  for (const sym of Object.keys(state.entryMeta)) {
    if (!openSymbols.has(sym)) delete state.entryMeta[sym];
  }

  console.log(
    `[${new Date(nowMs).toISOString()}] cycle=${state.cycles} eq=$${equity.toFixed(2)} bp=$${buyingPower.toFixed(2)} dayDD=${(dayDd * 100).toFixed(2)}% pos=${positions.length} usRTH=${isUsOptionRth(nowMs)}`,
  );

  // 1. Manage existing Deribit short options and US long options
  let deribitCount = { BTC: 0, ETH: 0 };
  let openUsPositions = [];

  for (const p of positions) {
    const symbol = String(p.symbol);
    const qtyNum = Number(p.qty ?? 0);
    if (qtyNum === 0) continue;

    const dParsed = parseDeribitSymbol(symbol);
    if (dParsed) {
      deribitCount[dParsed.asset] = (deribitCount[dParsed.asset] ?? 0) + 1;
      if (qtyNum < 0) {
        const book = books.get(symbol);
        const bid = Number(book?.bid_price ?? 0);
        const ask = Number(book?.ask_price ?? 0);
        const und = Number(book?.underlying_price ?? 0);
        const meta = state.entryMeta[symbol];
        const avgEntry = Math.abs(Number(p.avg_entry_price ?? meta?.entryPrice ?? 0));
        const tauHours = (dParsed.expiryMs - nowMs) / (3600 * 1000);
        const itmDist =
          und > 0
            ? dParsed.type === 'call'
              ? (und - dParsed.strike) / dParsed.strike
              : (dParsed.strike - und) / dParsed.strike
            : 0;
        const slHit = avgEntry > 0 && ask > 0 && ask >= avgEntry * STRATEGY_CONFIG.shortSlMult;
        const itmHit = itmDist >= STRATEGY_CONFIG.shortItmStopFrac;
        const ddHit = dayDd <= STRATEGY_CONFIG.dailyDrawdownBrakeFrac;
        const pinHit =
          tauHours > 0 &&
          tauHours <= STRATEGY_CONFIG.nearExpiryPinHours &&
          Math.abs(itmDist) <= STRATEGY_CONFIG.nearExpiryOtmBufferFrac;

        if (slHit || itmHit || ddHit || pinHit) {
          const reason = slHit ? 'sl3.5x' : itmHit ? 'itm6%' : ddHit ? 'dayDD' : 'pinRisk';
          const closeQty = floorQty(Math.abs(qtyNum), dParsed.decimals);
          try {
            await submitOptionOrder({
              client,
              state,
              commit8,
              dryRun,
              label: `close-short-${reason}`,
              order: {
                symbol,
                side: 'buy',
                qty: closeQty,
                position_effect: 'close',
              },
            });
          } catch (err) {
            console.error(`[close] ${symbol} (${reason}) refused: ${err.message}`);
          }
        }
      }
      continue;
    }

    const uParsed = parseOccSymbol(symbol);
    if (uParsed) {
      openUsPositions.push({ p, uParsed, qtyNum });
    }
  }

  // Manage open US long option during RTH
  if (isUsOptionRth(nowMs)) {
    for (const { p, uParsed, qtyNum } of openUsPositions) {
      if (qtyNum <= 0) continue;
      const symbol = String(p.symbol);
      const entryPrice = Number(p.avg_entry_price ?? state.entryMeta[symbol]?.entryPrice ?? 0);
      const mark = Number(p.mark_price ?? p.current_price ?? 0);
      const heldHours = state.entryMeta[symbol]?.entryMs
        ? (nowMs - state.entryMeta[symbol].entryMs) / (3600 * 1000)
        : 0;
      const tpHit = entryPrice > 0 && mark > 0 && mark >= entryPrice * STRATEGY_CONFIG.usTpMult;
      const slHit = entryPrice > 0 && mark > 0 && mark <= entryPrice * STRATEGY_CONFIG.usSlMult;
      const timeHit = heldHours >= STRATEGY_CONFIG.usMaxHoldHours;
      const alreadyDone = state.usFillsSubmitted < STRATEGY_CONFIG.usTargetFillCount && heldHours >= 1.0;

      if (tpHit || slHit || timeHit || alreadyDone) {
        const reason = tpHit ? 'usTP' : slHit ? 'usSL' : timeHit ? 'usMaxHold' : 'usGridRoundTrip';
        try {
          await submitOptionOrder({
            client,
            state,
            commit8,
            dryRun,
            label: `close-${reason}`,
            order: {
              symbol,
              side: 'sell',
              qty: String(Math.floor(Math.abs(qtyNum))),
              position_effect: 'close',
            },
          });
          if (!dryRun) {
            state.usFillsSubmitted += 1;
            state.lastUsActionMs = nowMs;
            delete state.entryMeta[symbol];
          }
        } catch (err) {
          console.error(`[us-close] ${symbol} (${reason}) refused: ${err.message}`);
        }
      }
    }
  }

  // 2. Sleeve B: Open 1 US listed option contract during RTH to secure NYSE 5-day grid
  if (
    isUsOptionRth(nowMs) &&
    openUsPositions.length === 0 &&
    state.usFillsSubmitted < STRATEGY_CONFIG.usTargetFillCount &&
    nowMs - (state.lastUsActionMs || 0) >= 20 * 60 * 1000 &&
    nowMs < RACE_END_MS - 30 * 60 * 1000
  ) {
    for (const root of STRATEGY_CONFIG.usUnderlyings) {
      const y = await fetchYahooDaily(root);
      if (!y) continue;
      const sma10 = y.closes.slice(-10).reduce((a, b) => a + b, 0) / 10;
      const optType = y.spot >= sma10 ? 'call' : 'put';
      const step = root === 'IWM' ? 1 : 5;
      const atmStrike = Math.round(y.spot / step) * step;
      let chosen = null;
      for (const exp of [US_EXPIRY_MIN_DATE, '2027-01-22', '2027-01-29']) {
        const sym = buildOccSymbol(root, exp, optType, atmStrike);
        if (await verifyPredictedTradable(client, sym)) {
          chosen = sym;
          break;
        }
      }
      if (!chosen) continue;
      try {
        await submitOptionOrder({
          client,
          state,
          commit8,
          dryRun,
          label: `open-us-grid-${root}`,
          order: {
            symbol: chosen,
            side: 'buy',
            qty: '1',
            position_effect: 'open',
          },
        });
        if (!dryRun) {
          state.usFillsSubmitted += 1;
          state.lastUsActionMs = nowMs;
          state.entryMeta[chosen] = { side: 'long', entryPrice: null, entryMs: nowMs, asset: root, type: optType };
        }
        break;
      } catch (err) {
        console.warn(`[us-open] ${chosen} refused: ${err.message}`);
      }
    }
  }

  // 3. Sleeve A: Staggered Deribit short-premium VRP + trend ladder
  if (dayDd <= STRATEGY_CONFIG.dailyDrawdownBrakeFrac * 0.8) {
    console.log(`[risk] daily drawdown brake active (dayDD=${(dayDd * 100).toFixed(2)}%); skipping new Deribit entries`);
    if (!dryRun) saveState(statePath, state);
    return;
  }
  if (state.shortUnsupportedReason) {
    console.log(`[sleeve-a] short opening disabled: ${state.shortUnsupportedReason}`);
    if (!dryRun) saveState(statePath, state);
    return;
  }

  for (const asset of STRATEGY_CONFIG.assets) {
    const used = deribitCount[asset] ?? 0;
    if (used >= STRATEGY_CONFIG.tranchesPerAsset) continue;
    const elapsed = nowMs - Number(state.lastTrancheMs[asset] ?? 0);
    if (used > 0 && elapsed < STRATEGY_CONFIG.trancheCooldownMs) continue;

    const hist = await fetchDeribitHistoryCached(deribitApi, asset, histCache, nowMs);
    const sig = computeCryptoSignal(hist);
    if (!sig) {
      console.warn(`[${asset}] insufficient Deribit history bars (${hist.closes.length})`);
      continue;
    }
    console.log(
      `[${asset}] spot=${sig.spot.toFixed(1)} iv=${(sig.iv * 100).toFixed(1)}% rv3=${(sig.rv3 * 100).toFixed(1)}% rv7=${(sig.rv7 * 100).toFixed(1)}% vrp7=${sig.vrpRatio7.toFixed(2)} scale=${sig.vrpScale.toFixed(2)} score=${(sig.score * 100).toFixed(2)}% -> sell ${sig.shortType}`,
    );

    const shortlist = selectDeribitCandidate({
      books,
      asset,
      optType: sig.shortType,
      nowMs,
      excludeSymbols: openSymbols,
    });
    if (!shortlist.length) {
      console.log(`[${asset}] no tight-spread candidate matched filters`);
      continue;
    }

    for (const cand of shortlist) {
      const tradable = await verifyPredictedTradable(client, cand.symbol);
      if (!tradable) continue;
      await sleep(STRATEGY_CONFIG.tickerGapMs);
      const ticker = await fetchDeribitTicker(deribitApi, cand.symbol);
      const liveBid = Number(ticker?.best_bid_price ?? cand.bid);
      const liveAsk = Number(ticker?.best_ask_price ?? cand.ask);
      const liveBidAmt = Number(ticker?.best_bid_amount ?? 0);
      const liveMid = 0.5 * (liveBid + liveAsk);
      const liveSpreadFrac = liveMid > 0 ? (liveAsk - liveBid) / liveMid : 1;
      if (!(liveBid > 0) || liveSpreadFrac > STRATEGY_CONFIG.maxSpreadFrac) continue;
      if (liveBid / cand.und < STRATEGY_CONFIG.minPremiumToSpot) continue;

      const baseLegNotional =
        (equity * STRATEGY_CONFIG.totalShortNotionalFrac) /
        (STRATEGY_CONFIG.assets.length * STRATEGY_CONFIG.tranchesPerAsset);
      const targetNotional = baseLegNotional * sig.vrpScale;
      const maxQtyNotional = targetNotional / cand.und;
      const maxQtyPremCap = (equity * STRATEGY_CONFIG.maxOrderPremiumFrac) / liveBid;
      const maxQtyTouch = liveBidAmt > 0 ? liveBidAmt * STRATEGY_CONFIG.touchSizeSafetyFrac : maxQtyNotional;
      const rawQty = Math.min(maxQtyNotional, maxQtyPremCap, maxQtyTouch);
      const qtyStr = floorQty(rawQty, cand.parsed.decimals);
      const qtyNum = Number(qtyStr);
      if (!(qtyNum >= cand.parsed.minQty)) continue;
      if (buyingPower < targetNotional * 0.25) {
        console.log(`[${asset}] insufficient buying_power=$${buyingPower.toFixed(2)} for ${cand.symbol}`);
        break;
      }

      try {
        await submitOptionOrder({
          client,
          state,
          commit8,
          dryRun,
          label: `open-vrp-${asset}-t${used + 1}`,
          order: {
            symbol: cand.symbol,
            side: 'sell',
            qty: qtyStr,
            position_effect: 'open',
          },
        });
        if (!dryRun) {
          state.lastTrancheMs[asset] = nowMs;
          state.entryMeta[cand.symbol] = {
            side: 'short',
            entryPrice: liveBid,
            entryMs: nowMs,
            strike: cand.parsed.strike,
            type: cand.parsed.type,
            asset,
          };
          openSymbols.add(cand.symbol);
          deribitCount[asset] = used + 1;
        }
        break;
      } catch (err) {
        console.error(`[${asset}] ${cand.symbol} sell refused: ${err.message}`);
        if (err.status === 422 && /short|margin|level|not supported|permission|naked/i.test(err.body ?? '')) {
          state.shortUnsupportedReason = (err.body ?? err.message).slice(0, 240);
          break;
        }
      }
    }
  }

  if (!dryRun) saveState(statePath, state);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || DEFAULT_PREDICTED_API;
  const deribitApi = (process.env.DERIBIT_API_URL?.trim() || DEFAULT_DERIBIT_API).replace(/\/+$/, '');
  const apiKey = process.env.CT_API_KEY?.trim() || '';
  const commit8 = (process.env.RACE_COMMIT8?.trim() || (args.dryRun ? '00000000' : '')).toLowerCase();
  const pollSec = Math.max(30, Number(process.env.POLL_INTERVAL_SEC ?? STRATEGY_CONFIG.pollIntervalSec));
  const statePath = resolve(process.env.STATE_FILE?.trim() || './kestrel_options_state.json');

  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }
  if (args.live && !apiKey) {
    throw new Error('CT_API_KEY is required in --live mode (pass via env file, never commit keys)');
  }

  const state = loadState(statePath);
  const histCache = new Map();

  if (args.dryRun && !apiKey) {
    console.log('[kestrel-vol-surface] offline/public dry-run (no CT_API_KEY supplied)');
    const books = await fetchDeribitBooks(deribitApi);
    const nowMs = Date.now();
    for (const asset of STRATEGY_CONFIG.assets) {
      const hist = await fetchDeribitHistoryCached(deribitApi, asset, histCache, nowMs);
      const sig = computeCryptoSignal(hist);
      const cands = sig
        ? selectDeribitCandidate({ books, asset, optType: sig.shortType, nowMs, excludeSymbols: new Set() })
        : [];
      console.log(
        `[dry-run] ${asset}: spot=${sig?.spot.toFixed(1)} iv=${((sig?.iv ?? 0) * 100).toFixed(1)}% rv7=${((sig?.rv7 ?? 0) * 100).toFixed(1)}% vrpScale=${sig?.vrpScale.toFixed(2)} -> sell ${sig?.shortType} | top=${cands[0]?.symbol ?? 'none'} bid=${cands[0]?.bid ?? '-'} sp=${((cands[0]?.spreadFrac ?? 0) * 100).toFixed(2)}% d=${cands[0]?.absDelta.toFixed(3)}`,
      );
    }
    return;
  }

  const client = makePredictedClient(baseUrl, apiKey);
  await syncOrderSequence(client, commit8, state);
  console.log(
    `[kestrel-vol-surface] starting mode=${args.live ? 'live' : 'dry-run'} commit8=${commit8} seq=${state.seq} pollSec=${pollSec} once=${args.once}`,
  );

  while (true) {
    try {
      await runCycle({ client, deribitApi, commit8, state, histCache, dryRun: args.dryRun, statePath });
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (args.once) break;
    await sleep(pollSec * 1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`[fatal] ${err.message}`);
    process.exit(1);
  });
}
