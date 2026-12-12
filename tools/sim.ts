// Deterministic synthetic sanity simulation of the v2 sizing/exit rules.
// Three regimes (uptrend, chop, dump), seeded PRNG, no clock or randomness
// from the environment. This mirrors the rule shape (pyramid adds at a cap,
// stop-loss, trailing exit, drawdown halt) on synthetic price paths; the
// authoritative backtest is the kit grade-local run on the dev window.

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

interface Regime { name: string; drift: number; vol: number; jumpP: number; jump: number }

const REGIMES: Regime[] = [
  { name: 'uptrend', drift: 0.0012, vol: 0.03, jumpP: 0.006, jump: 0.18 },
  { name: 'chop', drift: 0.0, vol: 0.035, jumpP: 0.004, jump: 0.12 },
  { name: 'dump', drift: -0.006, vol: 0.045, jumpP: 0.008, jump: -0.3 },
];

function run(regime: Regime, seed: number): { ret: number; dd: number; fills: number } {
  const rand = rng(seed);
  let cash = 10;
  let peakEquity = 10;
  let maxDd = 0;
  let fills = 0;
  // five concurrent synthetic coins, recycled on exit
  interface Pos { price: number; tokens: number; cost: number; peak: number; age: number; lastAdd: number }
  const positions: (Pos | null)[] = [null, null, null, null, null];
  const prices = [1, 1, 1, 1, 1];
  const lastShock = [0, 0, 0, 0, 0];
  for (let step = 0; step < 2000; step++) {
    let equity = cash;
    for (let i = 0; i < 5; i++) {
      const shock = (rand() - 0.5) * 2 * regime.vol + regime.drift +
        (rand() < regime.jumpP ? regime.jump * rand() : 0);
      lastShock[i] = shock;
      prices[i] = Math.max(0.01, prices[i] * (1 + shock));
      const p = positions[i];
      if (p) equity += p.tokens * prices[i] * 0.975;
    }
    if (equity > peakEquity) peakEquity = equity;
    maxDd = Math.max(maxDd, 1 - equity / peakEquity);
    const halted = equity < peakEquity * 0.62;
    for (let i = 0; i < 5; i++) {
      const price = prices[i];
      const p = positions[i];
      if (!p) {
        if (!halted && cash > 0.3 && lastShock[i] > 0.01 && rand() < 0.3) {
          const amount = Math.min(cash * 0.18, equity * 0.2);
          positions[i] = { price, tokens: (amount * 0.9875) / price, cost: amount, peak: price, age: 0, lastAdd: step };
          cash -= amount;
          fills++;
        }
        continue;
      }
      p.age++;
      if (price > p.peak) p.peak = price;
      const avg = p.cost / p.tokens;
      const gain = price / avg;
      const offPeak = price / p.peak;
      const trail = gain > 4 ? 0.88 : gain > 2 ? 0.90 : 0.92;
      if (gain < 0.82 || (p.peak / avg > 1.25 && offPeak < trail) || (p.age > 900 && gain < 1.08)) {
        cash += p.tokens * price * 0.975;
        positions[i] = null;
        prices[i] = 1; // recycle slot into a fresh coin
        fills++;
      } else if (!halted && step - p.lastAdd >= 8 && p.cost < equity * 0.40 && price >= avg * 0.97) {
        const amount = Math.min(cash * 0.25, equity * 0.40 - p.cost, 0.6);
        if (amount > 0.02) {
          p.tokens += (amount * 0.9875) / price;
          p.cost += amount;
          cash -= amount;
          p.lastAdd = step;
          fills++;
        }
      }
    }
  }
  let finalEquity = cash;
  for (let i = 0; i < 5; i++) {
    const p = positions[i];
    if (p) finalEquity += p.tokens * prices[i] * 0.975;
  }
  return { ret: finalEquity / 10 - 1, dd: maxDd, fills };
}

for (const regime of REGIMES) {
  const rets: number[] = [];
  let worstDd = 0;
  let fills = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const r = run(regime, seed * 7919);
    rets.push(r.ret);
    worstDd = Math.max(worstDd, r.dd);
    fills += r.fills;
  }
  rets.sort((a, b) => a - b);
  const median = rets[Math.floor(rets.length / 2)];
  console.log(
    `${regime.name}: median_ret=${(median * 100).toFixed(1)}% ` +
    `p10_ret=${(rets[4] * 100).toFixed(1)}% worst_dd=${(worstDd * 100).toFixed(1)}% ` +
    `avg_fills=${(fills / 40).toFixed(0)}`,
  );
}
