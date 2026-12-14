import { beforeEach, describe, expect, it, vi } from 'vitest';
import { instrumentListSchema } from '@/schemas/instrument';
import { orderSchema } from '@/schemas/order';
import { portfolioSchema } from '@/schemas/portfolio';

const saved = new Map<string, string>();
vi.mock('@/offline/storage', () => ({
  storage: {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  },
}));

const { mockFetch } = await import('./server');

const call = async (path: string, method = 'GET', body?: unknown, candidateId = 'alice') => {
  const response = await mockFetch(path, {
    method,
    headers: { 'X-Candidate-Id': candidateId, 'X-Enable-Bugs': 'off' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, json: (await response.json()) as unknown };
};
const buy = (quantity: number, extra: object = {}) =>
  call('/orders', 'POST', { instrument_id: 1, side: 'BUY', type: 'MARKET', quantity, ...extra });

beforeEach(() => saved.clear());

describe('mock backend', () => {
  it('serves instruments and search in the shape the schemas expect', async () => {
    const all = await call('/instruments');
    expect(instrumentListSchema.parse(all.json).length).toBeGreaterThan(0);
    const found = instrumentListSchema.parse((await call('/search?query=dyc')).json);
    expect(found.map((i) => i.ticker)).toEqual(['DYCA']);
  });

  it('fills a MARKET buy at the last price and updates the portfolio', async () => {
    const placed = await buy(2);
    expect(placed.status).toBe(201);
    expect(orderSchema.parse(placed.json)).toMatchObject({ status: 'FILLED', priceCents: 4572 });
    const portfolio = portfolioSchema.parse((await call('/portfolio')).json);
    expect(portfolio.cashCents).toBe(100_000_000 - 2 * 4572);
    expect(portfolio.holdings).toEqual([
      expect.objectContaining({ ticker: 'DYCA', quantity: 2, avgCostCents: 4572 }),
    ]);
  });

  it('keeps a LIMIT buy below the last price PENDING and reserves its cash', async () => {
    const placed = await buy(10, { type: 'LIMIT', price: 40 });
    expect(orderSchema.parse(placed.json).status).toBe('PENDING');
    const portfolio = portfolioSchema.parse((await call('/portfolio')).json);
    expect(portfolio.cashCents).toBe(100_000_000 - 10 * 4000);
    expect(portfolio.holdings).toEqual([]);
  });

  it('rejects an order the account cannot cover', async () => {
    const sell = await call('/orders', 'POST', {
      instrument_id: 1,
      side: 'SELL',
      type: 'MARKET',
      quantity: 1,
    });
    expect(orderSchema.parse(sell.json).status).toBe('REJECTED');
    expect(orderSchema.parse((await buy(1_000_000)).json).status).toBe('REJECTED');
  });

  it('answers 400 with an error text for invalid input', async () => {
    expect(await buy(1.5)).toEqual({
      status: 400,
      json: { error: 'Quantity must be a positive integer' },
    });
    expect((await buy(1, { type: 'LIMIT' })).status).toBe(400);
  });

  it('keeps one account per candidate id and resets it', async () => {
    await buy(1);
    expect((await call('/orders', 'GET', undefined, 'bob')).json).toEqual([]);
    expect((await call('/orders')).json).toHaveLength(1);
    await call('/reset', 'POST');
    expect((await call('/orders')).json).toEqual([]);
  });

  it('breaks the instrument shape at bug level hard', async () => {
    const response = await mockFetch('/instruments', { headers: { 'X-Enable-Bugs': 'hard' } });
    expect(instrumentListSchema.safeParse(await response.json()).success).toBe(false);
  });
});
