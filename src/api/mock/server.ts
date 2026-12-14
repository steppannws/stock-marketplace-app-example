import { storage } from '@/offline/storage';
import seedInstruments from './instruments.json';

/**
 * A local stand-in for the REST backend, used when `API_URL` is empty. It answers the same
 * paths, headers and JSON shapes (snake_case, float pesos) as a real server, so `request()`,
 * the zod schemas and every error path run unchanged. State is kept per candidate id in MMKV.
 */

type RawInstrument = (typeof seedInstruments)[number];
type RawOrder = {
  id: number;
  instrument_id: number;
  side: 'BUY' | 'SELL';
  type: 'MARKET' | 'LIMIT';
  quantity: number;
  price: number;
  status: 'FILLED' | 'PENDING' | 'REJECTED';
  created_at: string;
};

const INITIAL_CASH_CENTS = 100_000_000; // 1,000,000 ARS, like a fresh account on the server.
const LATENCY_MS = 250;

const instruments: RawInstrument[] = seedInstruments;
const cents = (pesos: number) => Math.round(pesos * 100);
const stateKey = (candidateId: string) => `mock-api.orders.${candidateId}`;

const loadOrders = (candidateId: string): RawOrder[] => {
  const saved = storage.getItem(stateKey(candidateId));
  return saved ? (JSON.parse(saved) as RawOrder[]) : [];
};
const saveOrders = (candidateId: string, orders: RawOrder[]) =>
  storage.setItem(stateKey(candidateId), JSON.stringify(orders));

/** Cash and holdings net of what PENDING orders reserve: the contract the app's schemas expect. */
export const buildPortfolio = (orders: RawOrder[]) => {
  let cashCents = INITIAL_CASH_CENTS;
  const positions = new Map<number, { quantity: number; boughtQty: number; boughtCents: number }>();
  for (const order of orders) {
    if (order.status === 'REJECTED') continue;
    const position = positions.get(order.instrument_id) ?? {
      quantity: 0,
      boughtQty: 0,
      boughtCents: 0,
    };
    const totalCents = cents(order.price) * order.quantity;
    if (order.side === 'BUY') {
      cashCents -= totalCents;
      if (order.status === 'FILLED') {
        position.quantity += order.quantity;
        position.boughtQty += order.quantity;
        position.boughtCents += totalCents;
      }
    } else {
      position.quantity -= order.quantity;
      if (order.status === 'FILLED') cashCents += totalCents;
    }
    positions.set(order.instrument_id, position);
  }
  const holdings = [...positions.entries()]
    .filter(([, position]) => position.quantity > 0)
    .flatMap(([instrumentId, position]) => {
      const instrument = instruments.find((i) => i.id === instrumentId);
      if (!instrument) return [];
      return [
        {
          instrument_id: instrumentId,
          ticker: instrument.ticker,
          quantity: position.quantity,
          last_price: instrument.last_price,
          close_price: instrument.close_price,
          avg_cost_price: Math.round(position.boughtCents / position.boughtQty) / 100,
        },
      ];
    });
  return { cash: cashCents / 100, holdings };
};

type OrderBody = {
  instrument_id?: unknown;
  side?: unknown;
  type?: unknown;
  quantity?: unknown;
  price?: unknown;
};

/** Validation errors answer 400; an order the account cannot cover is stored as REJECTED. */
export const createOrder = (orders: RawOrder[], body: OrderBody, now: Date): RawOrder | string => {
  const instrument = instruments.find((i) => i.id === body.instrument_id);
  if (!instrument) return 'Instrument not found';
  if (body.side !== 'BUY' && body.side !== 'SELL') return 'Invalid side';
  if (body.type !== 'MARKET' && body.type !== 'LIMIT') return 'Invalid order type';
  const quantity = body.quantity;
  if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity <= 0) {
    return 'Quantity must be a positive integer';
  }
  if (body.type === 'LIMIT' && (typeof body.price !== 'number' || body.price <= 0)) {
    return 'LIMIT orders need a price';
  }
  const price = body.type === 'LIMIT' ? Number(body.price) : instrument.last_price;
  const { cash, holdings } = buildPortfolio(orders);
  const owned = holdings.find((h) => h.instrument_id === instrument.id)?.quantity ?? 0;
  const covered = body.side === 'BUY' ? cents(price) * quantity <= cents(cash) : quantity <= owned;
  // A LIMIT order that already crosses the last price fills at once; prices never move here.
  const marketable =
    body.side === 'BUY' ? price >= instrument.last_price : price <= instrument.last_price;
  return {
    // Server-side id, like a database sequence. The client never makes ids.
    id: orders.reduce((max, o) => Math.max(max, o.id), 0) + 1,
    instrument_id: instrument.id,
    side: body.side,
    type: body.type,
    quantity,
    price,
    status: !covered ? 'REJECTED' : body.type === 'MARKET' || marketable ? 'FILLED' : 'PENDING',
    created_at: now.toISOString(),
  };
};

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

// Hand-parsed: React Native's URL polyfill does not implement `pathname` or `searchParams`.
const parsePath = (path: string) => {
  const [pathname = '', search = ''] = path.split('?');
  const query = search
    .split('&')
    .map((pair) => pair.split('='))
    .find(([key]) => key === 'query')?.[1];
  return { pathname, query: decodeURIComponent((query ?? '').replace(/\+/g, ' ')) };
};

const route = (method: string, path: string, candidateId: string, body: OrderBody): Response => {
  const url = parsePath(path);
  if (method === 'GET' && url.pathname === '/instruments') return json(200, instruments);
  if (method === 'GET' && url.pathname === '/search') {
    const query = url.query.trim().toUpperCase();
    return json(
      200,
      instruments.filter((i) => i.ticker.includes(query) || i.name.toUpperCase().includes(query)),
    );
  }
  if (!candidateId) return json(400, { error: 'X-Candidate-Id header is required' });
  const orders = loadOrders(candidateId);
  if (method === 'GET' && url.pathname === '/portfolio') return json(200, buildPortfolio(orders));
  if (method === 'GET' && url.pathname === '/orders') return json(200, orders);
  if (method === 'POST' && url.pathname === '/orders') {
    const order = createOrder(orders, body, new Date());
    if (typeof order === 'string') return json(400, { error: order });
    saveOrders(candidateId, [...orders, order]);
    return json(201, order);
  }
  if (method === 'POST' && url.pathname === '/reset') {
    saveOrders(candidateId, []);
    return json(200, { ok: true });
  }
  return json(404, { error: 'Not found' });
};

/**
 * Same signature as `fetch`. `X-Enable-Bugs` injects faults so the error states can be seen:
 * easy = slow, medium = one read in three fails with 500, hard = a malformed instrument list.
 */
export async function mockFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = (init.headers ?? {}) as Record<string, string>;
  const bugLevel = headers['X-Enable-Bugs'] ?? 'off';
  const method = init.method ?? 'GET';
  await new Promise((resolve) => setTimeout(resolve, bugLevel === 'easy' ? 2_000 : LATENCY_MS));
  if (init.signal?.aborted) throw new TypeError('Aborted');

  if (bugLevel === 'medium' && method === 'GET' && Math.random() < 1 / 3) {
    return json(500, { error: 'Injected server error' });
  }
  if (bugLevel === 'hard' && path === '/instruments') {
    return json(
      200,
      instruments.map((i, index) => (index === 0 ? { ...i, last_price: null } : i)),
    );
  }
  const body = typeof init.body === 'string' ? (JSON.parse(init.body) as OrderBody) : {};
  return route(method, path, headers['X-Candidate-Id'] ?? '', body);
}
