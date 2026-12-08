// Token Radar v2 — entrypoint for make.fun's "Build the best token launch radar" bounty.
// Node 22, standard library only. It reads the sealed DefiLlama snapshot, finds every
// protocol that records no token and is not a wrapped, staked or bridged product of a
// token that already trades, ranks them by an implied launch value, and writes the
// board, the dashboard data and the dossier.
//
// The value model is calibrated from the snapshot itself at run time, not from a
// hand-picked table: among the protocols in this snapshot that already trade, market
// cap grows as TVL to the power 0.68 (ordinary least squares on log market cap vs log
// TVL, 116 protocols after trimming ratios outside 0.005–10), not linearly — big
// protocols are worth less per TVL dollar than small ones (correlation −0.47 between
// log TVL and log market-cap/TVL). So the base value is A × TVL^α, with A and α fitted
// here, and each category's factor is its mean log-residual against that fit, shrunk
// toward 1 and capped. Seven-day growth is dampened, not amplified: in this snapshot
// a big 7-day TVL jump slightly predicts a lower market-cap/TVL ratio (correlation
// −0.16), so spikes mean-revert and one wild week cannot decide the board. Age shows
// no correlation with the market ratio, so it is kept small — a launch-readiness
// prior, not a value driver.
//
// Local run:  mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input input/snapshot.json
// The grader mounts the sealed snapshot at /input and sets MAKEFUN_OUTPUT_DIR to /output.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const AS_OF = '2026-11-14';

// ---------------------------------------------------------------- snapshot types

interface Protocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: Protocol[];
  watchlist: string[];
}

// ---------------------------------------------------------------- eligibility

// Categories that mark a wrapped, staked or bridged product of a token that trades.
const WRAPPED_CATEGORIES = new Set([
  'Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX',
]);
const EXCHANGE_PREFIXES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];
const VERSION_TAIL = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;

function recordsNoToken(p: Protocol): boolean {
  return p.gecko_id === null && p.symbol === null;
}

function isWrappedProduct(p: Protocol): boolean {
  if (p.category !== null && WRAPPED_CATEGORIES.has(p.category)) return true;
  if (VERSION_TAIL.test(p.name)) return true;
  if (WRAPPED_WORD.test(p.name)) return true;
  return EXCHANGE_PREFIXES.some((x) => p.name.startsWith(x));
}

// A protocol is a launch candidate when it records no token and is not a wrapped,
// staked or bridged product of one that trades. The snapshot's watchlist is the
// subset of these at or above the floor; the board also covers the ones below it.
function isCandidate(p: Protocol): boolean {
  return recordsNoToken(p) && !isWrappedProduct(p);
}

// ---------------------------------------------------------------- calibrated value model

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

// The protocols that already trade, with a usable market-cap/TVL ratio. Ratios
// outside 0.005–10 are trimmed: a handful of tiny-TVL protocols carry ratios in the
// hundreds, and they would drag any fit that kept them.
function tradedSet(protocols: Protocol[]): Protocol[] {
  return protocols.filter((p) => {
    if (p.mcap_usd === null || p.mcap_usd <= 0 || p.tvl_usd <= 0) return false;
    if (p.gecko_id !== null || p.symbol !== null) {
      const ratio = p.mcap_usd / p.tvl_usd;
      return ratio > 0.005 && ratio < 10;
    }
    return false;
  });
}

interface Calibration {
  tokened_n: number;
  alpha: number;
  intercept: number;
  scale: number;
  category_factors: { category: string; n: number; factor: number }[];
}

// Fit log market cap = intercept + alpha × log TVL over the traded set, then take
// each category's mean log-residual as its factor, shrunk toward 1 by n/(n+3) and
// capped at 0.4–2.5. Categories with fewer than 3 traded protocols get factor 1:
// one observation is not a category signal.
function calibrate(protocols: Protocol[]): Calibration {
  const traded = tradedSet(protocols);
  const xs = traded.map((p) => Math.log(p.tvl_usd));
  const ys = traded.map((p) => Math.log(p.mcap_usd));
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i++) {
    num += (xs[i]! - mx) * (ys[i]! - my);
    den += (xs[i]! - mx) ** 2;
  }
  const alpha = den === 0 ? 1 : num / den;
  const intercept = my - alpha * mx;
  const scale = Math.exp(intercept);
  const byCategory = new Map<string, number[]>();
  for (const p of traded) {
    const residual = Math.log(p.mcap_usd!) - (intercept + alpha * Math.log(p.tvl_usd));
    const key = p.category ?? 'Uncategorised';
    const list = byCategory.get(key) ?? [];
    list.push(residual);
    byCategory.set(key, list);
  }
  const category_factors = [...byCategory.entries()]
    .map(([category, residuals]) => {
      const n = residuals.length;
      if (n < 3) return { category, n, factor: 1 };
      const mean = residuals.reduce((a, b) => a + b, 0) / n;
      const shrunk = (n / (n + 3)) * mean;
      return { category, n, factor: Math.round(clamp(Math.exp(shrunk), 0.4, 2.5) * 100) / 100 };
    })
    .sort((a, b) => b.factor - a.factor);
  return { tokened_n: traded.length, alpha: Math.round(alpha * 1000) / 1000, intercept: Math.round(intercept * 100) / 100, scale: Math.round(scale * 10) / 10, category_factors };
}

function categoryFactor(cal: Calibration, category: string | null): number {
  if (category === null) return 1;
  return cal.category_factors.find((c) => c.category === category)?.factor ?? 1;
}

// Seven-day TVL change, dampened: clamped to −40%/+80% and weighted 0.5, so a
// +80% week lifts the value by 40% at most and the 4,448% outlier in this snapshot
// cannot move the board at all beyond the cap.
function growthFactor(change7d: number | null): number {
  if (change7d === null || !Number.isFinite(change7d)) return 1;
  return 1 + (clamp(change7d, -40, 80) / 100) * 0.5;
}

// Months the protocol has run with no token, to 2026-11-14. Worth up to +15% over
// three years: age is a launch-readiness prior, and the snapshot shows it does not
// predict the market ratio, so it stays small on purpose.
function ageFactor(listedAt: string | null): { factor: number; months: number | null } {
  if (listedAt === null) return { factor: 1, months: null };
  const listed = Date.parse(`${listedAt}T00:00:00Z`);
  const asOf = Date.parse(`${AS_OF}T00:00:00Z`);
  if (!Number.isFinite(listed)) return { factor: 1, months: null };
  const months = Math.max(0, (asOf - listed) / (1000 * 60 * 60 * 24 * 30.44));
  return { factor: 1 + (Math.min(months, 36) / 36) * 0.15, months: Math.round(months * 10) / 10 };
}

// Protocols on more chains have more places to farm and more users to reward:
// up to four chains count, +2% each, so breadth helps but never decides alone.
function chainFactor(chains: string[]): number {
  return 1 + Math.min(chains.length, 4) * 0.02;
}

interface Scored {
  p: Protocol;
  implied: number;
  base: number;
  catFactor: number;
  growth: number;
  age: number;
  chain: number;
}

function score(p: Protocol, cal: Calibration): Scored {
  const base = cal.scale * p.tvl_usd ** cal.alpha;
  const catFactor = categoryFactor(cal, p.category);
  const growth = growthFactor(p.change_7d);
  const { factor: age } = ageFactor(p.listed_at);
  const chain = chainFactor(p.chains);
  const implied = Math.max(1, Math.floor(base * catFactor * growth * age * chain));
  return { p, implied, base: Math.floor(base), catFactor, growth: Math.round(growth * 1000) / 1000, age: Math.round(age * 1000) / 1000, chain: Math.round(chain * 1000) / 1000 };
}

// ---------------------------------------------------------------- farm plans

function money(n: number): string {
  if (n >= 1_000_000_000) return `$${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`;
  return `$${Math.round(n / 1000)}K`;
}

// Capital for one farm position, by TVL tier: big protocols get a bigger position
// because their airdrops usually scale with deposit size, small ones a smaller one.
function capitalFor(p: Protocol): number {
  if (p.tvl_usd >= 1_000_000_000) return 250;
  if (p.tvl_usd >= 100_000_000) return 150;
  if (p.tvl_usd >= 20_000_000) return 100;
  return 50;
}

// How long to hold, from the protocol's age: younger protocols get a longer
// qualifying window, older ones a shorter one.
function holdDaysFor(listedAt: string | null): number {
  const { months } = ageFactor(listedAt);
  if (months === null) return 45;
  if (months < 6) return 60;
  if (months < 12) return 45;
  return 30;
}

// The first, category-specific action: what the farmer actually does on this
// protocol, in its own terms, not a generic "deposit into the product".
function actionFor(p: Protocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) return `Supply $${capital} of USDC to ${name} on ${chain} as collateral, borrow a small amount against it, and repay it — lending activity, not just a deposit, is what lending airdrops usually count.`;
  if (c.includes('dex')) return `Provide $${capital} of liquidity to ${name}'s deepest pool on ${chain} in a $20 to $50 range, and swap through it once a week so the position earns fees and shows trading activity.`;
  if (c.includes('yield') || c.includes('aggregator')) return `Deposit $${capital} into ${name}'s highest-TVL yield vault on ${chain} and leave the vault shares untouched; vault deposits are the position this category rewards.`;
  if (c.includes('rwa')) return `Mint $${capital} of ${name}'s yield-bearing token on ${chain} and hold it in the farm wallet; the token itself is the receipt the farm counts.`;
  if (c.includes('curator') || c.includes('allocator')) return `Deposit $${capital} into a ${name} curator vault on ${chain} and keep the vault shares for the full hold period; curator vaults pay for allocation, not for moving money in and out.`;
  if (c.includes('derivative') || c.includes('perpetual')) return `Deposit $${capital} of USDC as margin on ${name} and open one small hedged position per week; keep each position small so fees stay under $5 a week.`;
  if (c.includes('prediction')) return `Fund ${name} with $${capital} and place one small market position a week on a market you follow; one real position a week beats ten rushed ones.`;
  if (c.includes('basis')) return `Deposit $${capital} into ${name}'s basis strategy on ${chain} and let the funding-rate spread accrue; check the funding rate weekly and exit if it turns negative for two weeks.`;
  if (c.includes('chain')) return `Bridge $${capital} of USDC to ${name}'s chain and use it in the chain's own apps twice a week; chain farms reward on-chain activity, not a balance sitting idle.`;
  if (c.includes('staking') || c.includes('restak')) return `Stake $${capital} of the chain's staking asset through ${name} and keep the receipt token; do not unstake before the hold period ends.`;
  return `Deposit $${capital} of USDC into ${name}'s main ${p.category ?? 'DeFi'} product on ${chain} and keep the position open.`;
}

function farmSteps(p: Protocol): string[] {
  const chain = p.chains[0] ?? 'Ethereum';
  const other = p.chains[1] ? `, and later ${p.chains[1]} if the same vaults open there` : '';
  const capital = capitalFor(p);
  const hold = holdDaysFor(p.listed_at);
  const tvl = money(p.tvl_usd);
  return [
    `Open ${p.name} on ${chain}${other}. Connect a fresh wallet funded with $10 to $20 of ${chain} gas; keep this wallet separate from your main holdings so every farm action stays traceable.`,
    `${actionFor(p, capital, chain)} Cost: $${capital} of capital and about $${capital >= 150 ? 8 : 4} of gas. Time: 15 minutes to set up.`,
    `Use ${p.name} at least twice a week for 6 to 8 weeks: repeat its core action in small $20 to $50 amounts, because ${p.name} holds ${tvl} of TVL and airdrops usually reward deposits that stay through a full monthly snapshot, not a single burst.`,
    `Hold the position for at least ${hold} days so the activity is counted in more than one snapshot, and if ${p.name} runs points, quests or a leaderboard, complete every weekly task and claim the points the same week.`,
    `Screenshot each completed task and keep the transaction hashes in a farm log, since unclaimed or unrecorded activity is the usual reason a farm pays nothing; never pay anyone to claim, and only use the claim link the protocol itself publishes.`,
    `Check ${p.name} once a week and exit or reduce the position if its TVL falls by more than 20% in a week or a new token is announced, because the farm ends when the token launches and late exits usually pay the most in fees.`,
  ];
}

// ---------------------------------------------------------------- board build

interface BoardRow {
  slug: string;
  name: string;
  rank: number;
  implied_value_usd: number;
  farm_steps: string[];
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  on_watchlist: boolean;
  base_value_usd: number;
  category_factor: number;
  growth_factor: number;
  age_factor: number;
  chain_factor: number;
}

function buildBoard(snapshot: Snapshot, cal: Calibration): BoardRow[] {
  const watchlist = new Set(snapshot.watchlist);
  const candidates = snapshot.protocols.filter(isCandidate);
  const scored = candidates.map((p) => score(p, cal));
  // Highest implied value first; ties break on TVL, then on slug for determinism.
  scored.sort((a, b) => b.implied - a.implied || b.p.tvl_usd - a.p.tvl_usd || (a.p.slug < b.p.slug ? -1 : 1));
  const rows: BoardRow[] = [];
  let prev = Number.POSITIVE_INFINITY;
  for (const s of scored) {
    // Force a strictly falling value so the board is a ranking, never a tie.
    const v = Math.min(s.implied, prev - 1);
    prev = v;
    rows.push({
      slug: s.p.slug,
      name: s.p.name,
      rank: rows.length + 1,
      implied_value_usd: v,
      farm_steps: farmSteps(s.p),
      category: s.p.category,
      chains: s.p.chains,
      tvl_usd: s.p.tvl_usd,
      change_7d: s.p.change_7d,
      listed_at: s.p.listed_at,
      on_watchlist: watchlist.has(s.p.slug),
      base_value_usd: s.base,
      category_factor: s.catFactor,
      growth_factor: s.growth,
      age_factor: s.age,
      chain_factor: s.chain,
    });
  }
  return rows;
}

// Protocols that already trade, by market cap, for the dashboard's "already
// trades" view: the board shows the market's own value for these, never a model.
function liveRows(snapshot: Snapshot): { slug: string; name: string; category: string | null; tvl_usd: number; mcap_usd: number; change_7d: number | null }[] {
  return snapshot.protocols
    .filter((p) => !recordsNoToken(p) && p.category !== 'CEX' && p.mcap_usd !== null)
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0))
    .slice(0, 12)
    .map((p) => ({ slug: p.slug, name: p.name, category: p.category, tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd!, change_7d: p.change_7d }));
}

// ---------------------------------------------------------------- arguments

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq === undefined ? fallback : eq.slice(name.length + 3);
}

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`token radar: no snapshot at ${inputFile}: pass --input <snapshot.json|directory>\n`);
  process.exit(2);
}
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');
const snapshot = JSON.parse(readFileSync(inputFile, 'utf8')) as Snapshot;
const cal = calibrate(snapshot.protocols);
const board = buildBoard(snapshot, cal);
const watchlistCount = board.filter((r) => r.on_watchlist).length;
if (watchlistCount !== snapshot.watchlist.length) {
  process.stderr.write(`token radar: board covers ${watchlistCount} of ${snapshot.watchlist.length} watchlist protocols\n`);
  process.exit(1);
}

const radar = {
  as_of: snapshot.as_of,
  source: snapshot.source,
  floor_usd: snapshot.floor_usd,
  model: 'implied = A x TVL^alpha x category factor x growth(7d, clamped -40%/+80%, weight 0.5) x age(no-token months, to +15%) x chains; A and alpha fitted from the traded protocols in this snapshot (log mcap on log TVL), category factors are shrunk mean log-residuals against that fit',
  calibration: cal,
  rows: board,
  live: liveRows(snapshot),
};

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
writeFileSync(join(out, 'data.js'), `window.RADAR = ${JSON.stringify(radar)};\n`);

function copyDir(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

copyDir(join(HERE, 'dashboard'), join(out, 'dashboard'));
const shots = copyDir(join(HERE, 'screenshots'), join(out, 'screenshots'));
if (shots.length < 3) {
  process.stderr.write(`token radar: screenshots/ holds ${shots.length}: hand in 3, the board, a detail view and a filtered view\n`);
  process.exit(1);
}

writeFileSync(
  join(out, 'dossier.json'),
  buildDossier(out, {
    text_max_bytes: 65_536,
    screenshots: { max: 4, max_bytes: 524_288 },
    dashboard: { max_files: 400, max_bytes: 4_194_304 },
  }),
);

process.stdout.write(
  `token radar v2: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} on the watchlist, ${board.length} rows (${watchlistCount} watchlist, ${board.length - watchlistCount} early)\n` +
    `token radar v2: calibration from ${cal.tokened_n} traded protocols: alpha=${cal.alpha}, A=${cal.scale}\n` +
    `token radar v2: wrote board.json, data.js, dashboard/ and dossier.json to ${out}\n`,
);
