import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src';
import { expireOpenQuotes } from '../src/quotes';
import type { Env } from '../src/types';

type TestArtwork = {
  title: string;
  category: string;
  price: string;
  editionType?: string;
  editionSize?: number;
};

const artworks: Record<string, TestArtwork> = {
  'test-print': { title: 'Test print', category: 'Print', price: '£120', editionType: 'open' },
  'test-limited': { title: 'Test limited', category: 'Print', price: '£300', editionType: 'limited', editionSize: 50 },
  'test-original': { title: 'Test original', category: 'Painting', price: '£1,500', editionType: 'original' },
};

function testEnv(extra: Record<string, unknown> = {}): Env {
  return Object.assign(Object.create(env), {
    ALLOWED_GITHUB_USER_ID: '12345',
    SELLER_NAME: 'Jose Rodrigues',
    SELLER_WEBSITE: 'https://vlement.com',
    SELLER_EMAIL: 'sales@vlement.com',
    VERIFY_LIMITER: { limit: async () => ({ success: true }) },
    ...extra,
  }) as Env;
}

function stubExternalApis(mollie?: () => Response) {
  const stub = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.mollie.com') return mollie ? mollie() : new Response('{}', { status: 500 });
    if (url.pathname === '/user') return Response.json({ id: 12345 });
    if (url.pathname === '/repos/vlement-art/vlement-website') return Response.json({ permissions: { push: true } });
    const file = /\/contents\/src\/content\/artworks\/([a-z0-9-]+)\.md$/.exec(url.pathname);
    const artwork = file ? artworks[file[1]] : undefined;
    if (!artwork) return Response.json({ message: 'Not found' }, { status: 404 });
    const fields = [
      `title: ${artwork.title}`,
      `category: ${artwork.category}`,
      'available: true',
      'medium: Giclee print',
      'dimensions: 30 x 42 cm',
      `editionType: ${artwork.editionType}`,
      ...(artwork.editionSize ? [`editionSize: ${artwork.editionSize}`] : []),
      `price: ${artwork.price}`,
    ];
    const bytes = new TextEncoder().encode(`---\n${fields.join('\n')}\n---\n`);
    return Response.json({ name: `${file![1]}.md`, type: 'file', content: btoa(String.fromCharCode(...bytes)) });
  });
  vi.stubGlobal('fetch', stub);
  return stub;
}

function adminHeaders() {
  return {
    Authorization: `Bearer quotes-test-${crypto.randomUUID()}`,
    Origin: 'https://vlement.com',
    'Content-Type': 'application/json',
  };
}

function call(path: string, method: string, body?: unknown, e: Env = testEnv()) {
  return worker.fetch(new Request(`https://certificates.test${path}`, {
    method,
    headers: adminHeaders(),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), e);
}

function quoteBody(artworkSlug: string, overrides: Record<string, unknown> = {}) {
  return {
    customerName: 'Test customer',
    customerEmail: 'customer@example.com',
    deliveryMethod: 'uk_print',
    deliveryCost: 6.75,
    items: [{ artworkSlug }],
    ...overrides,
  };
}

async function createQuote(slug: string, overrides: Record<string, unknown> = {}, e?: Env) {
  const response = await call('/api/admin/quotes', 'POST', quoteBody(slug, overrides), e);
  expect(response.status).toBe(201);
  return response.json() as Promise<{
    quote: { quote_number: string; status: string; total: number; subtotal: number; expires_at: string; created_at: string };
    items: Array<{ unit_price: number; artwork_slug: string }>;
    paymentLink: { ok: boolean; message: string };
  }>;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('quote numbers', () => {
  it('starts at Q-000389, continues, and gives concurrent quotes different numbers', async () => {
    stubExternalApis();
    const first = await createQuote('test-print');
    const second = await createQuote('test-print');
    expect(first.quote.quote_number).toBe('Q-000389');
    expect(second.quote.quote_number).toBe('Q-000390');

    const concurrent = await Promise.all([1, 2, 3, 4].map(() => createQuote('test-print')));
    const numbers = concurrent.map(result => result.quote.quote_number);
    expect(new Set(numbers).size).toBe(4);
    const counter = await env.DB.prepare('SELECT last_value FROM quote_counter').first<{ last_value: number }>();
    expect(counter?.last_value).toBe(392 + 2);
  });
});

describe('quote authorisation and pricing', () => {
  it('rejects missing (401) and wrong (403) GitHub identities', async () => {
    const missing = await worker.fetch(new Request('https://certificates.test/api/admin/quotes'), testEnv());
    expect(missing.status).toBe(401);

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/user')) return Response.json({ id: 99999 });
      return Response.json({ permissions: { push: true } });
    }));
    const wrong = await call('/api/admin/quotes', 'POST', quoteBody('test-print'));
    expect(wrong.status).toBe(403);
  });

  it('takes the price from the artwork data and never from the browser', async () => {
    stubExternalApis();
    const result = await createQuote('test-original', { price: 1, subtotal: 1, total: 1, items: [{ artworkSlug: 'test-original', price: 1 }] });
    expect(result.items[0].unit_price).toBe(1500);
    expect(result.quote.subtotal).toBe(1500);
    expect(result.quote.total).toBe(1506.75);
    expect(result.quote.status).toBe('open');
    const sales = await env.DB.prepare("SELECT COUNT(*) AS n FROM sales WHERE artwork_slug = 'test-original'").first<{ n: number }>();
    expect(sales?.n).toBe(0);
  });

  it('rejects invalid input', async () => {
    stubExternalApis();
    const badEmail = await call('/api/admin/quotes', 'POST', quoteBody('test-print', { customerEmail: 'nope' }));
    expect(badEmail.status).toBe(400);
    const negative = await call('/api/admin/quotes', 'POST', quoteBody('test-print', { deliveryCost: -1 }));
    expect(negative.status).toBe(400);
    const missing = await call('/api/admin/quotes', 'POST', quoteBody('does-not-exist'));
    expect(missing.status).toBeGreaterThanOrEqual(400);
  });
});

describe('payment links', () => {
  it('falls back to a manual link when Mollie is not configured, and uses Mollie when it is', async () => {
    stubExternalApis();
    const manual = await createQuote('test-print');
    expect(manual.paymentLink.ok).toBe(false);
    expect(manual.paymentLink.message).toMatch(/MOLLIE_API_KEY/);
    const pasted = await call('/api/admin/quotes/payment-link', 'POST', {
      quoteNumber: manual.quote.quote_number, url: 'https://pay.example.com/abc',
    });
    expect(pasted.status).toBe(200);
    const bad = await call('/api/admin/quotes/payment-link', 'POST', {
      quoteNumber: manual.quote.quote_number, url: 'http://insecure.example.com',
    });
    expect(bad.status).toBe(400);

    const mollie = vi.fn(() => Response.json({ id: 'pl_test', _links: { paymentLink: { href: 'https://paymentlink.mollie.com/pl_test' } } }, { status: 201 }));
    const stub = stubExternalApis(mollie);
    const created = await createQuote('test-print', {}, testEnv({ MOLLIE_API_KEY: 'test_secret_key' }));
    expect(created.paymentLink.ok).toBe(true);
    const calls = stub.mock.calls as unknown as Array<[RequestInfo | URL, RequestInit]>;
    const request = calls.find(([input]) => String(input).includes('api.mollie.com'))![1];
    const sent = JSON.parse(String(request.body));
    expect(sent.amount).toEqual({ currency: 'GBP', value: '126.75' });
    expect(sent.description).toBe(created.quote.quote_number);
    expect(sent.expiresAt).toMatch(/\+00:00$/);
    const qr = await call(`/api/admin/quotes/qr?quoteNumber=${created.quote.quote_number}`, 'GET');
    expect(qr.headers.get('Content-Type')).toBe('image/svg+xml');
    expect(await qr.text()).toContain('<svg');
  });
});

describe('mark as paid', () => {
  it('creates exactly one sale and one invoice, and is safe to repeat', async () => {
    stubExternalApis();
    const created = await createQuote('test-limited');
    const number = created.quote.quote_number;
    const noSaleYet = await env.DB.prepare("SELECT COUNT(*) AS n FROM sales WHERE artwork_slug = 'test-limited'").first<{ n: number }>();
    expect(noSaleYet?.n).toBe(0);

    const first = await call('/api/admin/quotes/paid', 'POST', { quoteNumber: number });
    expect(first.status).toBe(201);
    const paid = await first.json() as { quote: { status: string; invoice_number: string; sale_id: string }; sale: { sale_number: string } };
    expect(paid.quote.status).toBe('paid');
    expect(paid.quote.invoice_number).toMatch(/^VL-\d{6}$/);

    const again = await call('/api/admin/quotes/paid', 'POST', { quoteNumber: number });
    expect(again.status).toBe(200);
    expect((await again.json() as { alreadyPaid: boolean }).alreadyPaid).toBe(true);

    const sales = await env.DB.prepare(
      "SELECT sale_number, edition_number, invoice_number, price, delivery FROM sales WHERE artwork_slug = 'test-limited'",
    ).all<{ edition_number: number; invoice_number: string; price: number; delivery: number }>();
    expect(sales.results).toHaveLength(1);
    expect(sales.results[0].edition_number).toBe(1);
    expect(sales.results[0].invoice_number).toBe(paid.quote.invoice_number);
    expect(sales.results[0].delivery).toBe(6.75);

    const invoice = await call(`/api/admin/sales/receipt?saleNumber=${paid.sale.sale_number}`, 'GET');
    const html = await invoice.text();
    expect(html).toContain('INVOICE');
    expect(html).toContain(`Quote reference: ${number}`);
  });

  it('refuses expired and cancelled quotes until they are reopened', async () => {
    stubExternalApis();
    const created = await createQuote('test-print');
    const number = created.quote.quote_number;
    await env.DB.prepare("UPDATE quotes SET expires_at = '2020-01-01T00:00:00.000Z' WHERE quote_number = ?").bind(number).run();
    const expired = await call('/api/admin/quotes/paid', 'POST', { quoteNumber: number });
    expect(expired.status).toBe(409);
    const detail = await (await call(`/api/admin/quotes/detail?quoteNumber=${number}`, 'GET')).json() as { quote: { status: string } };
    expect(detail.quote.status).toBe('expired');
    const none = await env.DB.prepare("SELECT COUNT(*) AS n FROM sales WHERE notes = ?").bind(`Quote ${number}`).first<{ n: number }>();
    expect(none?.n).toBe(0);

    const reopened = await call('/api/admin/quotes/reopen', 'POST', { quoteNumber: number });
    expect(reopened.status).toBe(200);
    const reopenedBody = await reopened.json() as { quote: { status: string; quote_number: string; expires_at: string } };
    expect(reopenedBody.quote.status).toBe('open');
    expect(reopenedBody.quote.quote_number).toBe(number);
    expect(new Date(reopenedBody.quote.expires_at).getTime()).toBeGreaterThan(Date.now() + 6 * 86_400_000);

    const cancelled = await call('/api/admin/quotes/cancel', 'POST', { quoteNumber: number });
    expect((await cancelled.json() as { quote: { status: string } }).quote.status).toBe('cancelled');
    const blocked = await call('/api/admin/quotes/paid', 'POST', { quoteNumber: number });
    expect(blocked.status).toBe(409);
  });
});

describe('quote expiry job', () => {
  it('only expires open quotes past their date', async () => {
    stubExternalApis();
    const open = await createQuote('test-print');
    const paid = await createQuote('test-print');
    const cancelled = await createQuote('test-print');
    const future = await createQuote('test-print');
    const past = '2020-01-01T00:00:00.000Z';
    for (const quote of [open, paid, cancelled]) {
      await env.DB.prepare('UPDATE quotes SET expires_at = ? WHERE quote_number = ?').bind(past, quote.quote.quote_number).run();
    }
    await env.DB.prepare("UPDATE quotes SET status = 'paid' WHERE quote_number = ?").bind(paid.quote.quote_number).run();
    await env.DB.prepare("UPDATE quotes SET status = 'cancelled' WHERE quote_number = ?").bind(cancelled.quote.quote_number).run();

    const changed = await expireOpenQuotes(env);
    expect(changed).toBe(1);
    const status = async (quote: { quote: { quote_number: string } }) => (await env.DB.prepare(
      'SELECT status FROM quotes WHERE quote_number = ?',
    ).bind(quote.quote.quote_number).first<{ status: string }>())?.status;
    expect(await status(open)).toBe('expired');
    expect(await status(paid)).toBe('paid');
    expect(await status(cancelled)).toBe('cancelled');
    expect(await status(future)).toBe('open');
    const sales = await env.DB.prepare('SELECT COUNT(*) AS n FROM sales').first<{ n: number }>();
    expect(sales?.n).toBeGreaterThanOrEqual(0);
  });
});

describe('quote document', () => {
  it('uses the invoice layout with the quote number, valid-until date, delivery line and terms', async () => {
    stubExternalApis();
    const created = await createQuote('test-print', {}, testEnv());
    await call('/api/admin/quotes/payment-link', 'POST', { quoteNumber: created.quote.quote_number, url: 'https://pay.example.com/abc' });
    const response = await call(`/api/admin/quotes/document?quoteNumber=${created.quote.quote_number}`, 'GET');
    const html = await response.text();
    expect(html).toContain('QUOTE');
    expect(html).toContain(created.quote.quote_number);
    expect(html).toContain('Valid until');
    expect(html).toContain('Delivery');
    expect(html).toContain('<svg');
    expect(html).toContain('[TODO: return postage policy - decision pending]');
    expect(html).toContain('Quote valid for 7 days. Prices in GBP.');
    expect(html).toContain('@page { size: A4; margin: 0 }');
    expect(html).toMatch(/Valid until<\/p><p[^>]*>\d{2}-\d{2}-\d{4}</);
  });
});
