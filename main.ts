// Token Radar — entrypoint for make.fun's "Build the best token launch radar" bounty.
// Node 22, standard library only. It reads the sealed DefiLlama snapshot, finds every
// protocol that records no token and is not a wrapped, staked or bridged product of a
// token that already trades, ranks them by an implied launch value derived from the
// snapshot's own figures, and writes the board, the dashboard data and the dossier.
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

// ---------------------------------------------------------------- value model

// What a token is worth if the protocol launched one today, as a multiple of the
// TVL it already holds. The multiple is the model's whole claim: capital-allocating
// and risk-curating protocols keep more of their TVL as token value than a chain or
// a payments rail does, because their users are already paying for the service the
// token would govern and share fees from.
const CATEGORY_MULTIPLE: Record<string, number> = {
  'Risk Curators': 0.42,
  'Onchain Capital Allocator': 0.40,
  'Lending': 0.34,
  'Dexs': 0.32,
  'Yield': 0.30,
  'Yield Aggregator': 0.30,
  'CDP': 0.28,
  'RWA': 0.26,
  'Derivatives': 0.26,
  'Collateral Markets': 0.26,
  'Restaking': 0.24,
  'Prediction Market': 0.24,
  'Payments': 0.20,
  'Chain': 0.18,
};
const DEFAULT_MULTIPLE = 0.28;

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

// Seven-day TVL change, clamped so one wild week cannot decide the board:
// -30% halves the growth factor's lift, +30% lifts it by 60%.
function growthFactor(change7d: number | null): number {
  if (change7d === null || !Number.isFinite(change7d)) return 1;
  return 1 + (clamp(change7d, -30, 30) / 100) * 2;
}

// Months the protocol has run with no token, to 2026-11-14. A longer no-token run
// means more users accrued before any launch, worth up to +20%; a protocol listed
// in the last month gets no bonus, one with no listed date gets the middle value.
function ageFactor(listedAt: string | null): number {
  if (listedAt === null) return 1;
  const listed = Date.parse(`${listedAt}T00:00:00Z`);
  const asOf = Date.parse(`${AS_OF}T00:00:00Z`);
  if (!Number.isFinite(listed)) return 1;
  const months = Math.max(0, (asOf - listed) / (1000 * 60 * 60 * 24 * 30.44));
  return 1 + (Math.min(months, 36) / 36) * 0.2;
}

// Protocols on more chains have more places to farm and more users to reward:
// up to four chains count, +2.5% each, so breadth helps but never decides alone.
function chainFactor(chains: string[]): number {
  return 1 + Math.min(chains.length, 4) * 0.025;
}

function impliedValue(p: Protocol): number {
  const multiple = CATEGORY_MULTIPLE[p.category ?? ''] ?? DEFAULT_MULTIPLE;
  const value = p.tvl_usd * multiple * growthFactor(p.change_7d) * ageFactor(p.listed_at) * chainFactor(p.chains);
  return Math.max(1, Math.floor(value));
}

// ---------------------------------------------------------------- farm plans

function money(n: number): string {
  if (n >= 1_000_000_000) return `$${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`;
  return `$${Math.round(n / 1000)}K`;
}

function farmSteps(p: Protocol): string[] {
  const chain = p.chains[0] ?? 'Ethereum';
  const other = p.chains[1] ? `, and later ${p.chains[1]} if the same vaults open there` : '';
  const cat = p.category ?? 'DeFi';
  const tvl = money(p.tvl_usd);
  return [
    `Open ${p.name} on ${chain}${other} and connect a fresh wallet funded with $10 to $20 of ${chain} gas; keep this wallet separate from your main holdings so every farm action stays traceable.`,
    `Deposit into ${p.name}'s main ${cat} product with $100 to $500 and leave it working for at least 4 weeks, because ${p.name} holds ${tvl} of TVL and airdrops usually reward deposits that stay through a full monthly snapshot.`,
    `Use ${p.name} at least twice a week for 6 to 8 weeks: repeat the core action of its ${cat} product, such as supplying, swapping or rebalancing, in small $20 to $50 amounts so the activity looks like real use and not a single burst.`,
    `If ${p.name} runs points, quests or a leaderboard, complete every weekly task and claim the points the same week; screenshot each completed task and keep the transaction hashes, since unclaimed or unrecorded activity is the usual reason a farm pays nothing.`,
    `Watch ${p.name}'s official announcements once a week and exit or reduce the position if its TVL falls by more than 20% in a week or a new token is announced, because the farm ends when the token launches and late exits usually pay the most in fees.`,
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
}

function buildBoard(snapshot: Snapshot): BoardRow[] {
  const watchlist = new Set(snapshot.watchlist);
  const candidates = snapshot.protocols.filter(isCandidate);
  const scored = candidates.map((p) => ({ p, value: impliedValue(p) }));
  // Highest implied value first; ties break on TVL, then on slug for determinism.
  scored.sort((a, b) => b.value - a.value || b.p.tvl_usd - a.p.tvl_usd || (a.p.slug < b.p.slug ? -1 : 1));
  const rows: BoardRow[] = [];
  let prev = Number.POSITIVE_INFINITY;
  for (const { p, value } of scored) {
    // Force a strictly falling value so the board is a ranking, never a tie.
    const v = Math.min(value, prev - 1);
    prev = v;
    rows.push({
      slug: p.slug,
      name: p.name,
      rank: rows.length + 1,
      implied_value_usd: v,
      farm_steps: farmSteps(p),
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      change_7d: p.change_7d,
      listed_at: p.listed_at,
      on_watchlist: watchlist.has(p.slug),
    });
  }
  return rows;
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
const board = buildBoard(snapshot);
const watchlistCount = board.filter((r) => r.on_watchlist).length;
if (watchlistCount !== snapshot.watchlist.length) {
  process.stderr.write(`token radar: board covers ${watchlistCount} of ${snapshot.watchlist.length} watchlist protocols\n`);
  process.exit(1);
}

const radar = {
  as_of: snapshot.as_of,
  source: snapshot.source,
  floor_usd: snapshot.floor_usd,
  model: 'implied = TVL x category multiple x growth(7d, clamped +/-30%) x age(no-token months, to +20%) x chains',
  rows: board,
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
  `token radar: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} on the watchlist, ${board.length} rows (${watchlistCount} watchlist, ${board.length - watchlistCount} early)\n` +
    `token radar: wrote board.json, data.js, dashboard/ and dossier.json to ${out}\n`,
);
