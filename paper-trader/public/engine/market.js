const GECKO = 'https://api.geckoterminal.com/api/v2/networks/solana';
const DEX = 'https://api.dexscreener.com/latest/dex/pairs/solana';
const RUGCHECK = 'https://api.rugcheck.xyz/v1/tokens';

export class SourceError extends Error {
  constructor(source, status, detail) {
    super(`${source}: ${status || detail || 'network error'}`);
    this.source = source;
    this.status = status;
  }
}

async function getJson(source, url) {
  let res;
  try {
    res = await fetch(url, {
      headers: { accept: 'application/json' },
      cache: 'no-store',
      signal: AbortSignal.timeout(12000),
    });
  } catch (err) {
    throw new SourceError(source, 0, err?.name);
  }
  if (!res.ok) throw new SourceError(source, res.status);
  try {
    return await res.json();
  } catch {
    throw new SourceError(source, 0, 'invalid JSON');
  }
}

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

const stripNetwork = (id) => String(id ?? '').replace(/^solana_/, '');

export function parseGeckoPool(raw) {
  const a = raw.attributes;
  const m5 = a.transactions?.m5 ?? {};
  return {
    pool: a.address,
    mint: stripNetwork(raw.relationships?.base_token?.data?.id),
    quoteMint: stripNetwork(raw.relationships?.quote_token?.data?.id),
    dex: raw.relationships?.dex?.data?.id ?? 'unknown',
    symbol: String(a.name ?? '?').split(' / ')[0].slice(0, 24),
    createdAt: Date.parse(a.pool_created_at) || 0,
    priceUsd: num(a.base_token_price_usd),
    liquidityUsd: num(a.reserve_in_usd),
    volume5m: num(a.volume_usd?.m5),
    change5m: num(a.price_change_percentage?.m5),
    change1h: num(a.price_change_percentage?.h1),
    buys5m: num(m5.buys),
    sells5m: num(m5.sells),
    buyers5m: num(m5.buyers),
    sellers5m: num(m5.sellers),
    traders5m: num(m5.unique_traders) || Math.max(num(m5.buyers), num(m5.sellers)),
  };
}

export function parseDexPair(raw) {
  return {
    pool: raw.pairAddress,
    priceUsd: num(raw.priceUsd),
    priceNative: num(raw.priceNative),
    baseReserve: num(raw.liquidity?.base),
    quoteReserve: num(raw.liquidity?.quote),
    liquidityUsd: num(raw.liquidity?.usd),
  };
}

export function parseRugReport(raw, pool) {
  const known = raw.knownAccounts ?? {};
  const isPool = (h) => known[h.owner]?.type === 'AMM' || known[h.address]?.type === 'AMM' || h.owner === pool;
  const holders = (raw.topHolders ?? []).filter((h) => !isPool(h)).map((h) => num(h.pct));
  const ext = raw.token_extensions ?? {};
  const market = (raw.markets ?? []).find((m) => m.pubkey === pool);
  return {
    mintAuthority: Boolean(raw.mintAuthority),
    freezeAuthority: Boolean(raw.freezeAuthority),
    transferFeePct: num(raw.transferFee?.pct),
    restricted: Boolean(ext.nonTransferable || ext.permanentDelegate || ext.transferHook
      || ext.defaultAccountState || ext.pausableConfig),
    rugged: Boolean(raw.rugged),
    lpLockedPct: market ? num(market.lp?.lpLockedPct) : null,
    maxHolderPct: Math.max(0, ...holders),
    top10Pct: holders.slice(0, 10).reduce((a, b) => a + b, 0),
    totalHolders: num(raw.totalHolders),
    insiders: num(raw.graphInsidersDetected),
  };
}

export function createMarket() {
  return {
    async newPools(page) {
      const body = await getJson('gecko', `${GECKO}/new_pools?page=${page}`);
      return (body.data ?? []).map(parseGeckoPool);
    },
    async pools(addresses) {
      const body = await getJson('gecko', `${GECKO}/pools/multi/${addresses.join(',')}`);
      return (body.data ?? []).map(parseGeckoPool);
    },
    async quotes(addresses) {
      const body = await getJson('dex', `${DEX}/${addresses.join(',')}`);
      return (body.pairs ?? []).map(parseDexPair);
    },
    async rugReport(mint, pool) {
      try {
        return parseRugReport(await getJson('rugcheck', `${RUGCHECK}/${mint}/report`), pool);
      } catch (err) {
        // RugCheck answers 400/404 for tokens it has not indexed; that is not an outage.
        if (err.status === 400 || err.status === 404) return null;
        throw err;
      }
    },
  };
}
