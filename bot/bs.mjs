// Pure Node.js 22+ Black-Scholes-Merton pricing, Greeks, and implied volatility utilities.
// Zero external dependencies; used by live evaluation and historical simulation.

const INV_SQRT_2PI = 1 / Math.sqrt(2 * Math.PI);
const SECONDS_PER_YEAR = 365 * 86400;

/** Standard normal probability density function. */
export function normPdf(x) {
  return Math.exp(-0.5 * x * x) * INV_SQRT_2PI;
}

/** Standard normal cumulative distribution function (Abramowitz & Stegun 26.2.17). */
export function normCdf(x) {
  if (!Number.isFinite(x)) return x > 0 ? 1 : 0;
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * ax);
  const poly =
    t *
    (0.254829592 +
      t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-ax * ax);
  return 0.5 * (1 + sign * erf);
}

/**
 * European option price and Greeks under Black-76 / Black-Scholes with carry rate `r`.
 * For Deribit USDC options, set r = 0 and forward F = underlying_price.
 * @param {object} p
 * @param {number} p.spot - Underlying or forward price
 * @param {number} p.strike - Option strike
 * @param {number} p.tauYears - Time to expiry in years
 * @param {number} p.sigma - Annualized volatility (e.g. 0.60 for 60%)
 * @param {'call'|'put'} p.type
 * @param {number} [p.rate=0] - Annualized risk-free rate
 */
export function bsPriceGreeks({ spot, strike, tauYears, sigma, type, rate = 0 }) {
  const isCall = type === 'call';
  if (tauYears <= 1e-8 || sigma <= 1e-6) {
    const intrinsic = isCall ? Math.max(0, spot - strike) : Math.max(0, strike - spot);
    const delta = isCall ? (spot > strike ? 1 : spot < strike ? 0 : 0.5) : spot < strike ? -1 : spot > strike ? 0 : -0.5;
    return { price: intrinsic, delta, gamma: 0, vega: 0, thetaPerDay: 0, d1: 0, d2: 0 };
  }

  const df = Math.exp(-rate * tauYears);
  const sqrtT = Math.sqrt(tauYears);
  const sigSqrtT = sigma * sqrtT;
  const d1 = (Math.log(spot / strike) + (rate + 0.5 * sigma * sigma) * tauYears) / sigSqrtT;
  const d2 = d1 - sigSqrtT;

  const nd1 = normCdf(d1);
  const nd2 = normCdf(d2);
  const pdf = normPdf(d1);

  const price = isCall
    ? spot * nd1 - strike * df * nd2
    : strike * df * (1 - nd2) - spot * (1 - nd1);
  const delta = isCall ? nd1 : nd1 - 1;
  const gamma = pdf / (spot * sigSqrtT);
  const vega = spot * pdf * sqrtT * 0.01; // per +1 vol point
  const thetaAnn =
    -(spot * pdf * sigma) / (2 * sqrtT) +
    (isCall ? -rate * strike * df * nd2 : rate * strike * df * (1 - nd2));

  return {
    price: Math.max(0, price),
    delta,
    gamma,
    vega,
    thetaPerDay: thetaAnn / 365,
    d1,
    d2,
  };
}

/** Compute Deribit option fee per contract in USD: 0.03% of underlying, capped at 12.5% of premium. */
export function deribitFeePerUnit(underlyingPrice, optionPrice) {
  if (!(underlyingPrice > 0) || !(optionPrice > 0)) return 0;
  return Math.min(0.0003 * underlyingPrice, 0.125 * optionPrice);
}

/** Compute US listed option fee per order (commission + regulatory estimate). */
export function usOptionFeeEstimate(contracts, pricePerShare, isSell) {
  const comm = Math.max(1.0, 0.65 * contracts);
  const occCatOrf = 0.055 * contracts;
  const salesFees = isSell ? 0.0029 * contracts + 0.0000278 * (contracts * 100 * pricePerShare) : 0;
  return comm + occCatOrf + salesFees;
}

/** Apply predicted.gg option fill price rule (buy=ask, sell=bid, >5% spread adds 10% spread penalty). */
export function predictedFillPrice({ bid, ask, side }) {
  if (!(bid > 0) || !(ask > 0) || ask < bid) return null;
  const spread = ask - bid;
  const mid = 0.5 * (bid + ask);
  const spreadFrac = spread / mid;
  if (spreadFrac > 0.10 && spread > 0.10) return null; // refused by predicted.gg
  const penalty = spreadFrac > 0.05 ? 0.10 * spread : 0;
  return side === 'buy' ? ask + penalty : Math.max(0.01, bid - penalty);
}

const MONTH_MAP = {
  JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
  JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11,
};

/** Parse Deribit USDC option symbol like BTC_USDC-29JAN27-50000-C. */
export function parseDeribitSymbol(symbol) {
  const m = /^(BTC|ETH)_USDC-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:\.\d+)?)-([CP])$/.exec(symbol);
  if (!m) return null;
  const [, asset, dayStr, monStr, yrStr, strikeStr, cp] = m;
  const month = MONTH_MAP[monStr];
  if (month === undefined) return null;
  const expiryMs = Date.UTC(2000 + Number(yrStr), month, Number(dayStr), 8, 0, 0);
  return {
    venue: 'DERIBIT',
    asset,
    underlying: `${asset}-USD`,
    strike: Number(strikeStr),
    type: cp === 'C' ? 'call' : 'put',
    expiryMs,
    multiplier: 1,
    minQty: asset === 'BTC' ? 0.01 : 0.1,
    decimals: asset === 'BTC' ? 2 : 1,
  };
}

/** Parse US OCC option symbol like SPY270115C00740000. */
export function parseOccSymbol(symbol) {
  const m = /^([A-Z]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/.exec(symbol);
  if (!m) return null;
  const [, root, yy, mm, dd, cp, strike8] = m;
  const expiryMs = Date.UTC(2000 + Number(yy), Number(mm) - 1, Number(dd), 21, 0, 0);
  return {
    venue: 'ALPACA_OPRA',
    asset: root,
    underlying: root,
    strike: Number(strike8) / 1000,
    type: cp === 'C' ? 'call' : 'put',
    expiryMs,
    multiplier: 100,
    minQty: 1,
    decimals: 0,
  };
}

/** Convert remaining milliseconds to annualized time to expiry (ACT/365). */
export function msToTauYears(expiryMs, nowMs) {
  return Math.max(0, (expiryMs - nowMs) / (SECONDS_PER_YEAR * 1000));
}

/** Compute annualized MPPM(gamma) over daily return series (252 trading days/yr). */
export function computeMppm(dailyReturns, { gamma = 10, rfAnnual = 0.042, periodsPerYear = 252 } = {}) {
  if (!dailyReturns.length) return 0;
  const rfPeriod = Math.pow(1 + rfAnnual, 1 / periodsPerYear) - 1;
  let sumG = 0;
  for (const r of dailyReturns) {
    if (!(1 + r > 0)) return -100;
    const ratio = (1 + r) / (1 + rfPeriod);
    sumG += Math.pow(ratio, 1 - gamma);
  }
  const avgG = sumG / dailyReturns.length;
  if (!(avgG > 0) || !Number.isFinite(avgG)) return -100;
  const mppm = (periodsPerYear / (1 - gamma)) * Math.log(avgG);
  return Math.max(-100, mppm);
}

/** Compute max drawdown from an array of equity curve values. */
export function computeMaxDrawdown(equities) {
  let peak = -Infinity;
  let maxDd = 0;
  for (const eq of equities) {
    if (eq > peak) peak = eq;
    if (peak > 0) {
      const dd = (peak - eq) / peak;
      if (dd > maxDd) maxDd = dd;
    }
  }
  return maxDd;
}

/** Format quantity floored to exact decimal step without scientific notation. */
export function floorQty(qty, decimals) {
  if (!(qty > 0)) return (0).toFixed(decimals);
  const scale = 10 ** decimals;
  const floored = Math.floor(qty * scale + 1e-9) / scale;
  return floored.toFixed(decimals);
}

/** Compute annualized realized volatility from hourly log-returns. */
export function realizedVolHourly(closes, windowBars) {
  if (closes.length < windowBars + 1) return null;
  const slice = closes.slice(-(windowBars + 1));
  const rets = [];
  for (let i = 1; i < slice.length; i += 1) {
    if (slice[i] > 0 && slice[i - 1] > 0) {
      rets.push(Math.log(slice[i] / slice[i - 1]));
    }
  }
  if (rets.length < 12) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(variance * 8760);
}
