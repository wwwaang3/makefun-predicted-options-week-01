// Walk-forward backtester for Kestrel Vol Surface over 360d hourly Deribit BTC/ETH + DVOL.
// Reproduces exact predicted.gg spread/slippage rules, Deribit 0.03% fee (12.5% cap),
// empirical skew smile, and annualized MPPM(gamma=10) over 5-day rolling windows.
// Usage: node bot/backtest.mjs [path/to/deribit_hist.json]

import { existsSync, readFileSync } from 'node:fs';
import {
  bsPriceGreeks,
  computeMaxDrawdown,
  computeMppm,
  deribitFeePerUnit,
  predictedFillPrice,
  realizedVolHourly,
} from './bs.mjs';
import { STRATEGY_CONFIG } from './runner.mjs';

const DEFAULT_DATA = './deribit_hist.json';

function alignSeries(raw) {
  const pxMap = new Map(raw.px.map(([ts, v]) => [ts, v]));
  const dvMap = new Map(raw.dvol.map(([ts, v]) => [ts, v]));
  return [...pxMap.keys()]
    .filter((k) => dvMap.has(k))
    .sort((a, b) => a - b)
    .map((ts) => ({ ts, spot: pxMap.get(ts), dvol: dvMap.get(ts) / 100 }));
}

function smileIv(dvol, spot, strike, type) {
  const lm = Math.log(strike / spot);
  const skew = lm < 0 ? -0.35 * lm + 0.9 * lm * lm : 0.12 * lm + 0.7 * lm * lm;
  const putPrem = type === 'put' && lm < -0.02 ? 0.03 : 0;
  return Math.max(0.20, Math.min(1.80, dvol * (1 + skew) + putPrem));
}

function quoteOption(spot, strike, tauDays, dvol, type, spreadFrac) {
  const sigma = smileIv(dvol, spot, strike, type);
  const g = bsPriceGreeks({ spot, strike, tauYears: Math.max(0, tauDays / 365), sigma, type, rate: 0 });
  const mid = g.price;
  return {
    mid,
    bid: Math.max(0.01, mid * (1 - spreadFrac / 2)),
    ask: Math.max(0.02, mid * (1 + spreadFrac / 2)),
    delta: g.delta,
  };
}

function pickStrikeByDelta(spot, tauDays, dvol, type, targetDelta) {
  let best = null;
  let bestErr = Infinity;
  const step = spot > 10000 ? 500 : 25;
  for (let k = Math.floor((spot * 0.70) / step) * step; k <= Math.ceil((spot * 1.35) / step) * step; k += step) {
    const q = quoteOption(spot, k, tauDays, dvol, type, 0.03);
    const err = Math.abs(Math.abs(q.delta) - targetDelta);
    if (err < bestErr) {
      bestErr = err;
      best = { strike: k, ...q };
    }
  }
  return best;
}

function simulate({ btc, eth, spreadFrac, mode }) {
  const out = [];
  const minLen = Math.min(btc.length, eth.length);
  const ser = { BTC: btc, ETH: eth };
  const dtes = [3, 4, 5];

  for (let s = 336; s + 120 < minLen; s += 24) {
    let cash = 100_000;
    const pos = [];
    let fills = 0;
    let fees = 0;
    let ruined = false;
    const dailyEq = [cash];
    let dayStart = cash;

    const eqAt = (idx) => {
      let e = cash;
      for (const p of pos) {
        const b = ser[p.asset][idx];
        const td = Math.max(0, (p.exp - b.ts) / 86_400_000);
        const mark =
          td <= 0
            ? p.type === 'call'
              ? Math.max(0, b.spot - p.k)
              : Math.max(0, p.k - b.spot)
            : quoteOption(b.spot, p.k, td, b.dvol, p.type, spreadFrac).mid;
        e += (p.side === 'long' ? 1 : -1) * p.qty * mark;
      }
      return e;
    };

    for (let step = 0; step < 120; step += 1) {
      const idx = s + step;
      const eq = eqAt(idx);
      if (eq <= 0) {
        ruined = true;
        break;
      }
      if (step > 0 && step % 24 === 0) {
        dailyEq.push(eq);
        dayStart = eq;
      }
      const dayDd = (eq - dayStart) / dayStart;

      for (let i = pos.length - 1; i >= 0; i -= 1) {
        const p = pos[i];
        const b = ser[p.asset][idx];
        const td = (p.exp - b.ts) / 86_400_000;
        if (td <= 0) {
          const payoff = p.type === 'call' ? Math.max(0, b.spot - p.k) : Math.max(0, p.k - b.spot);
          cash += (p.side === 'long' ? 1 : -1) * p.qty * payoff;
          pos.splice(i, 1);
          continue;
        }
        if (p.side === 'short') {
          const q = quoteOption(b.spot, p.k, td, b.dvol, p.type, spreadFrac);
          const itmDist = p.type === 'call' ? (b.spot - p.k) / p.k : (p.k - b.spot) / p.k;
          if (
            q.ask >= p.entry * STRATEGY_CONFIG.shortSlMult ||
            itmDist >= STRATEGY_CONFIG.shortItmStopFrac ||
            dayDd <= STRATEGY_CONFIG.dailyDrawdownBrakeFrac
          ) {
            const px = predictedFillPrice({ bid: q.bid, ask: q.ask, side: 'buy' }) ?? q.ask;
            const fee = deribitFeePerUnit(b.spot, px) * p.qty;
            cash -= p.qty * px + fee;
            fees += fee;
            fills += 1;
            pos.splice(i, 1);
          }
        }
      }

      if (mode === 'kestrel_vrp_ladder') {
        if (step <= 48 && step % 4 === 0 && dayDd > STRATEGY_CONFIG.dailyDrawdownBrakeFrac * 0.8) {
          const curEq = eqAt(idx);
          for (const asset of STRATEGY_CONFIG.assets) {
            const arr = ser[asset];
            const b = arr[idx];
            const used = pos.filter((p) => p.asset === asset).length;
            if (used >= STRATEGY_CONFIG.tranchesPerAsset) continue;
            const closes = arr.slice(idx - 168, idx + 1).map((x) => x.spot);
            const rv7 = realizedVolHourly(closes, 168) ?? 0.55;
            const vrp7 = b.dvol / Math.max(0.20, rv7);
            const vrpScale = Math.max(
              STRATEGY_CONFIG.vrpMinScale,
              Math.min(
                STRATEGY_CONFIG.vrpMaxScale,
                ((vrp7 - 0.85) / 0.30) * (STRATEGY_CONFIG.vrpMaxScale - STRATEGY_CONFIG.vrpMinScale) +
                  STRATEGY_CONFIG.vrpMinScale,
              ),
            );
            const m24 = (b.spot - arr[idx - 24].spot) / arr[idx - 24].spot;
            const m72 = (b.spot - arr[idx - 72].spot) / arr[idx - 72].spot;
            const m14d = (b.spot - arr[idx - 336].spot) / arr[idx - 336].spot;
            const score = 0.35 * m24 + 0.40 * m72 + 0.25 * m14d;
            const type = score >= 0 ? 'put' : 'call';
            const dte = dtes[used % dtes.length];
            const pk = pickStrikeByDelta(b.spot, dte, b.dvol, type, STRATEGY_CONFIG.targetDelta);
            const q = quoteOption(b.spot, pk.strike, dte, b.dvol, type, spreadFrac);
            const px = predictedFillPrice({ bid: q.bid, ask: q.ask, side: 'sell' });
            if (!px || px / b.spot < STRATEGY_CONFIG.minPremiumToSpot) continue;

            const dec = asset === 'BTC' ? 2 : 1;
            const legNot =
              ((curEq * STRATEGY_CONFIG.totalShortNotionalFrac) /
                (STRATEGY_CONFIG.assets.length * STRATEGY_CONFIG.tranchesPerAsset)) *
              vrpScale;
            const qty =
              Math.floor(Math.min((curEq * STRATEGY_CONFIG.maxOrderPremiumFrac) / px, legNot / b.spot) * 10 ** dec) /
              10 ** dec;
            if (qty < (asset === 'BTC' ? 0.01 : 0.1)) continue;
            const fee = deribitFeePerUnit(b.spot, px) * qty;
            cash += qty * px - fee;
            fees += fee;
            fills += 1;
            pos.push({ asset, side: 'short', type, k: pk.strike, qty, entry: px, exp: b.ts + dte * 86_400_000 });
          }
        }
      } else if (mode === 'baseline_long_atm' && step === 0) {
        for (const asset of STRATEGY_CONFIG.assets) {
          const arr = ser[asset];
          const b = arr[idx];
          const mom = (b.spot - arr[idx - 72].spot) / arr[idx - 72].spot;
          const type = mom >= 0 ? 'call' : 'put';
          const pk = pickStrikeByDelta(b.spot, 5, b.dvol, type, 0.50);
          const q = quoteOption(b.spot, pk.strike, 5, b.dvol, type, spreadFrac);
          const px = predictedFillPrice({ bid: q.bid, ask: q.ask, side: 'buy' });
          if (!px) continue;
          const dec = asset === 'BTC' ? 2 : 1;
          const qty = Math.floor(((100_000 * 0.03) / px) * 10 ** dec) / 10 ** dec;
          if (qty <= 0) continue;
          const fee = deribitFeePerUnit(b.spot, px) * qty;
          cash -= qty * px + fee;
          fees += fee;
          fills += 1;
          pos.push({ asset, side: 'long', type, k: pk.strike, qty, entry: px, exp: b.ts + 5 * 86_400_000 });
        }
      }
    }

    dailyEq.push(ruined ? 0 : eqAt(s + 119));
    const rets = [];
    for (let i = 1; i < dailyEq.length; i += 1) {
      rets.push(dailyEq[i - 1] > 0 ? dailyEq[i] / dailyEq[i - 1] - 1 : -1);
    }
    const mppm10 = ruined ? -100 : computeMppm(rets, { gamma: 10, rfAnnual: 0.042, periodsPerYear: 252 });
    const mppm3 = ruined ? -100 : computeMppm(rets, { gamma: 3, rfAnnual: 0.042, periodsPerYear: 252 });
    out.push({
      mppm10,
      mppm3,
      retPct: (dailyEq.at(-1) / 100_000 - 1) * 100,
      maxDd: computeMaxDrawdown(dailyEq),
      fills,
      fees,
      ruined,
    });
  }
  return out;
}

function printSummary(label, rows) {
  const n = rows.length;
  const ms = rows.map((r) => r.mppm10).sort((a, b) => a - b);
  const ds = rows.map((r) => r.maxDd).sort((a, b) => a - b);
  const q = (arr, p) => arr[Math.min(arr.length - 1, Math.floor(p * arr.length))];
  const avgM = ms.reduce((a, b) => a + b, 0) / n;
  const avgR = rows.reduce((a, b) => a + b.retPct, 0) / n;
  const avgFees = rows.reduce((a, b) => a + b.fees, 0) / n;
  const avgFills = rows.reduce((a, b) => a + b.fills, 0) / n;
  const pPos = (rows.filter((r) => r.mppm10 > 0).length / n) * 100;
  const p05 = (rows.filter((r) => r.mppm10 > 0.5).length / n) * 100;
  const ruins = rows.filter((r) => r.ruined).length;
  console.log(
    `${label.padEnd(30)} | N=${n} | medM10=${q(ms, 0.5).toFixed(2).padStart(5)} avgM10=${avgM.toFixed(2).padStart(5)} p10=${q(ms, 0.1).toFixed(2).padStart(5)} p90=${q(ms, 0.9).toFixed(2).padStart(5)} | avgRet=${avgR.toFixed(2).padStart(5)}% | >0=${pPos.toFixed(1)}% >0.5=${p05.toFixed(1)}% | p90DD=${(q(ds, 0.9) * 100).toFixed(2)}% | fills=${avgFills.toFixed(1)} fees=$${avgFees.toFixed(0)} ruin=${ruins}`,
  );
}

const dataPath = process.argv[2] ?? DEFAULT_DATA;
if (!existsSync(dataPath)) {
  console.error(`Pass path to historical Deribit hourly JSON: node bot/backtest.mjs <file>`);
  process.exit(1);
}
const raw = JSON.parse(readFileSync(dataPath, 'utf8'));
const btc = alignSeries(raw.BTC);
const eth = alignSeries(raw.ETH);
console.log(`Loaded ${Math.min(btc.length, eth.length)} aligned hourly bars (${new Date(btc[0].ts).toISOString().slice(0, 10)} -> ${new Date(btc.at(-1).ts).toISOString().slice(0, 10)})`);

for (const spreadFrac of [0.035, 0.060]) {
  console.log(`\n--- spread=${(spreadFrac * 100).toFixed(1)}% (predicted.gg fee + slippage rules) ---`);
  printSummary('kestrel_vrp_ladder', simulate({ btc, eth, spreadFrac, mode: 'kestrel_vrp_ladder' }));
  printSummary('baseline_long_atm', simulate({ btc, eth, spreadFrac, mode: 'baseline_long_atm' }));
}
