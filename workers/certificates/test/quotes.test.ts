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

  it('combines several artworks into one invoice number, one sale each, delivery once', async () => {
    stubExternalApis();
    const created = await createQuote('test-print', { items: [{ artworkSlug: 'test-print' }, { artworkSlug: 'test-original' }] });
    expect(created.items).toHaveLength(2);
    expect(created.quote.subtotal).toBe(1620);
    expect(created.quote.total).toBe(1626.75);
    const duplicate = await call('/api/admin/quotes', 'POST', quoteBody('test-print', { items: [{ artworkSlug: 'test-print' }, { artworkSlug: 'test-print' }] }));
    expect(duplicate.status).toBe(400);

    const number = created.quote.quote_number;
    const doc = await (await call(`/api/admin/quotes/document?quoteNumber=${number}`, 'GET')).text();
    expect(doc).toContain('Test original');

    const paidResponse = await call('/api/admin/quotes/paid', 'POST', { quoteNumber: number });
    expect(paidResponse.status).toBe(201);
    const paid = await paidResponse.json() as { quote: { invoice_number: string }; sale: { sale_number: string }; sales: unknown[] };
    expect(paid.sales).toHaveLength(2);
    await call('/api/admin/quotes/paid', 'POST', { quoteNumber: number });

    const sales = await env.DB.prepare('SELECT invoice_number, delivery, price FROM sales WHERE notes = ? ORDER BY rowid')
      .bind(`Quote ${number}`).all<{ invoice_number: string; delivery: number; price: number }>();
    expect(sales.results).toHaveLength(2);
    expect(new Set(sales.results.map(row => row.invoice_number)).size).toBe(1);
    expect(sales.results[0].invoice_number).toBe(paid.quote.invoice_number);
    expect(sales.results.map(row => row.delivery)).toEqual([6.75, 0]);

    const html = await (await call(`/api/admin/sales/receipt?saleNumber=${paid.sale.sale_number}`, 'GET')).text();
    expect(html).toContain('Test original');
    expect(html).toContain('1,626.75');
  });

  it('assigns edition numbers per item, supports open edition quantity, and rejects quantity on originals', async () => {
    stubExternalApis();
    const bad = await call('/api/admin/quotes', 'POST', quoteBody('test-original', { items: [{ artworkSlug: 'test-original', quantity: 2 }] }));
    expect(bad.status).toBe(400);
    const created = await createQuote('test-print', { items: [{ artworkSlug: 'test-limited' }, { artworkSlug: 'test-print', quantity: 2 }] });
    expect(created.quote.subtotal).toBe(540);
    const number = created.quote.quote_number;
    const response = await call('/api/admin/quotes/paid', 'POST', { quoteNumber: number });
    expect(response.status).toBe(201);
    const sales = await env.DB.prepare('SELECT artwork_slug, item_type, edition_number, invoice_number, delivery FROM sales WHERE notes = ? ORDER BY rowid')
      .bind(`Quote ${number}`).all<{ artwork_slug: string; edition_number: number | null; invoice_number: string; delivery: number }>();
    expect(sales.results.map(row => row.artwork_slug)).toEqual(['test-limited', 'test-print', 'test-print']);
    expect(sales.results[0].edition_number).toBeGreaterThanOrEqual(1);
    expect(sales.results[1].edition_number).toBeNull();
    expect(new Set(sales.results.map(row => row.invoice_number)).size).toBe(1);
    expect(sales.results.map(row => row.delivery)).toEqual([6.75, 0, 0]);
  });

  it('creates nothing and names the item when one item cannot be sold', async () => {
    stubExternalApis();
    const blocked = await createQuote('test-print', { items: [{ artworkSlug: 'test-print' }, { artworkSlug: 'test-original' }] });
    const other = await createQuote('test-original');
    // Earlier tests may already have sold the original; either way it must be sold before the blocked quote is paid.
    await call('/api/admin/quotes/paid', 'POST', { quoteNumber: other.quote.quote_number });
    const soldCount = await env.DB.prepare("SELECT COUNT(*) AS n FROM sales WHERE artwork_slug = 'test-original' AND status = 'active'").first<{ n: number }>();
    expect(soldCount?.n).toBeGreaterThan(0);

    const response = await call('/api/admin/quotes/paid', 'POST', { quoteNumber: blocked.quote.quote_number });
    expect(response.status).toBe(409);
    expect((await response.json() as { error: string }).error).toContain('Test original');
    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM sales WHERE notes = ?')
      .bind(`Quote ${blocked.quote.quote_number}`).first<{ n: number }>();
    expect(count?.n).toBe(0);
    const detail = await (await call(`/api/admin/quotes/detail?quoteNumber=${blocked.quote.quote_number}`, 'GET')).json() as { quote: { status: string; invoice_number: string | null } };
    expect(detail.quote.status).toBe('open');
    expect(detail.quote.invoice_number).toBeNull();
  });

  it('two simultaneous mark-as-paid requests create one sale and one invoice; stale claims resume', async () => {
    stubExternalApis();
    const created = await createQuote('test-print');
    const number = created.quote.quote_number;
    const results = await Promise.all([1, 2].map(() => call('/api/admin/quotes/paid', 'POST', { quoteNumber: number })));
    expect(results.map(r => r.status).sort()).toContain(201);
    expect(results.every(r => [200, 201, 409].includes(r.status))).toBe(true);
    const sales = await env.DB.prepare('SELECT invoice_number FROM sales WHERE notes = ?').bind(`Quote ${number}`).all<{ invoice_number: string }>();
    expect(sales.results).toHaveLength(1);

    // Another quote gets a different invoice number, and the two counters are independent.
    const other = await createQuote('test-print');
    const otherPaid = await (await call('/api/admin/quotes/paid', 'POST', { quoteNumber: other.quote.quote_number })).json() as { quote: { invoice_number: string } };
    expect(otherPaid.quote.invoice_number).not.toBe(sales.results[0].invoice_number);
    const counters = await env.DB.prepare(
      'SELECT (SELECT last_value FROM invoice_counter) AS inv, (SELECT last_value FROM quote_counter) AS q',
    ).first<{ inv: number; q: number }>();
    expect(`VL-${String(counters!.inv).padStart(6, '0')}`).toBe(otherPaid.quote.invoice_number);
    expect(`Q-${String(counters!.q).padStart(6, '0')}`).not.toBe(otherPaid.quote.invoice_number);

    // A fresh claim blocks a second caller; a stale one (crashed attempt) can be taken over.
    const third = await createQuote('test-print');
    const n3 = third.quote.quote_number;
    await env.DB.prepare('UPDATE quotes SET paid_at = ? WHERE quote_number = ?').bind(new Date().toISOString(), n3).run();
    expect((await call('/api/admin/quotes/paid', 'POST', { quoteNumber: n3 })).status).toBe(409);
    await env.DB.prepare('UPDATE quotes SET paid_at = ? WHERE quote_number = ?').bind(new Date(Date.now() - 10 * 60 * 1000).toISOString(), n3).run();
    expect((await call('/api/admin/quotes/paid', 'POST', { quoteNumber: n3 })).status).toBe(201);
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
    expect(html).toContain('Test customer');
    expect(html).toContain('Delivery');
    expect(html).toContain('<svg');
    expect(html).not.toContain('TODO');
    expect(html).toContain('Changed your mind?');
    expect(html).toContain('Withdrawal form');
    expect(html).toContain('To: Jose Rodrigues, sales@vlement.com');
    expect(html).not.toContain('Estimated maximum return cost');
    expect(html).toContain('href="https://vlement.com/privacy"');
    expect(html).toContain('Quote valid for 7 days. Prices in GBP.');
    expect(html).toContain('@page { size: A4; margin: 0 }');
    expect(html).toMatch(/Valid until<\/p><p[^>]*>\d{2}-\d{2}-\d{4}</);
  });

  it('shows the return cost only when set, and hides the cancellation blocks for made-to-order quotes (also on the invoice)', async () => {
    stubExternalApis();
    const withCost = await createQuote('test-print', { maxReturnCost: 85.5 });
    const html = await (await call(`/api/admin/quotes/document?quoteNumber=${withCost.quote.quote_number}`, 'GET')).text();
    expect(html).toContain('Estimated maximum return cost: £85.50');

    const bespoke = await createQuote('test-limited', { madeToOrder: true, maxReturnCost: 50 });
    const bespokeHtml = await (await call(`/api/admin/quotes/document?quoteNumber=${bespoke.quote.quote_number}`, 'GET')).text();
    expect(bespokeHtml).not.toContain('Changed your mind?');
    expect(bespokeHtml).not.toContain('Withdrawal form');
    expect(bespokeHtml).toContain('Privacy Policy');

    const paid = await (await call('/api/admin/quotes/paid', 'POST', { quoteNumber: bespoke.quote.quote_number })).json() as { sale: { sale_number: string } };
    const invoice = await (await call(`/api/admin/sales/receipt?saleNumber=${encodeURIComponent(paid.sale.sale_number)}`, 'GET')).text();
    expect(invoice).not.toContain('Changed your mind?');

    const paidCost = await (await call('/api/admin/quotes/paid', 'POST', { quoteNumber: withCost.quote.quote_number })).json() as { sale: { sale_number: string } };
    const costInvoice = await (await call(`/api/admin/sales/receipt?saleNumber=${encodeURIComponent(paidCost.sale.sale_number)}`, 'GET')).text();
    expect(costInvoice).toContain('Changed your mind?');
    expect(costInvoice).toContain('Withdrawal form');
    expect(costInvoice).toContain('Estimated maximum return cost: £85.50');
  });
});

describe('quote email', () => {
  const emailEnv = () => testEnv({ RESEND_API_KEY: 'test-key', RECEIPT_FROM_ADDRESS: 'Jose Rodrigues <sales@vlement.com>', RECEIPT_REPLY_TO: 'inbox@example.com' });
  const stubWithResend = (resend: () => Response) => {
    const base = stubExternalApis();
    const stub = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      if (new URL(String(input)).hostname === 'api.resend.com') return resend();
      return base(input);
    });
    vi.stubGlobal('fetch', stub);
    return stub;
  };
  const emailedAt = async (number: string) =>
    (await env.DB.prepare('SELECT emailed_at FROM quotes WHERE quote_number = ?').bind(number).first<{ emailed_at: string | null }>())?.emailed_at;

  it('sends through Resend and marks the quote emailed only after success', async () => {
    const stub = stubWithResend(() => Response.json({ id: 'email-1' }));
    const created = await createQuote('test-print', {}, emailEnv());
    const number = created.quote.quote_number;
    expect(await emailedAt(number)).toBeNull();
    const response = await call('/api/admin/quotes/email', 'POST', { quoteNumber: number }, emailEnv());
    expect(response.status).toBe(200);
    expect(await emailedAt(number)).not.toBeNull();
    const sent = stub.mock.calls.find(([url]) => new URL(String(url)).hostname === 'api.resend.com')!;
    const payload = JSON.parse(String((sent[1] as RequestInit).body));
    expect(payload).toMatchObject({ to: ['customer@example.com'], reply_to: 'inbox@example.com', subject: `Quote ${number}` });
    expect(payload.html).toContain('Changed your mind?');
    expect(payload.text).toContain('Withdrawal form');
    expect(payload.text).toContain('Privacy Policy');
  });

  it('does not mark the quote emailed when Resend fails, and explains the daily limit', async () => {
    stubWithResend(() => Response.json({ name: 'internal' }, { status: 500 }));
    const created = await createQuote('test-print', {}, emailEnv());
    const number = created.quote.quote_number;
    const failed = await call('/api/admin/quotes/email', 'POST', { quoteNumber: number }, emailEnv());
    expect(failed.status).toBe(502);
    expect(await emailedAt(number)).toBeNull();

    stubWithResend(() => Response.json({ name: 'daily_quota_exceeded' }, { status: 429 }));
    const limited = await call('/api/admin/quotes/email', 'POST', { quoteNumber: number }, emailEnv());
    expect(limited.status).toBe(429);
    expect(((await limited.json()) as { error: string }).error).toContain('daily email limit');
    expect(await emailedAt(number)).toBeNull();
  });

  it('is not sent when email is not configured', async () => {
    stubExternalApis();
    const bare = testEnv({ RESEND_API_KEY: '' });
    const created = await createQuote('test-print');
    const response = await call('/api/admin/quotes/email', 'POST', { quoteNumber: created.quote.quote_number }, bare);
    expect(response.status).toBe(503);
  });
});
