import QRCode from 'qrcode/lib/core/qrcode';
import { renderReceipt } from './receipt';
import type { ReceiptExtraItem, ReceiptSale } from './receipt';
import { ensureInvoiceNumber } from './invoice-number';
import type { CertificateType, Env } from './types';

export const QUOTE_VALID_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const deliveryMethods = ['uk_print', 'original', 'international', 'other'] as const;
const quoteNumberPattern = /^Q-\d{6}$/;
const MAX_QUOTE_ITEMS = 10;
const CLAIM_TIMEOUT_MS = 2 * 60 * 1000;
const MAX_QUANTITY = 20;

export class QuoteError extends Error {
  constructor(public status: 400 | 404 | 409 | 502, message: string) {
    super(message);
  }
}

export interface QuoteArtwork {
  slug: string;
  title: string;
  available: boolean;
  editionType: string;
  editionSize: number | null;
  price: string;
  medium?: string;
  dimensions?: string;
}

export interface QuoteSaleInput {
  artworkSlug: string;
  itemType: CertificateType;
  editionNumber: number | null;
  buyerName: string;
  buyerEmail: string | null;
  saleDate: string;
  price: number;
  delivery: number;
  currency: string;
  notes: string;
}

// The quote code reuses the sale code and the existing helpers in index.ts through this object,
// so there is one source of truth for sales and a single authorisation path.
export interface QuoteDeps {
  getArtwork(request: Request, env: Env, slug: string): Promise<QuoteArtwork>;
  createSale(request: Request, env: Env, sale: QuoteSaleInput): Promise<{
    inserted: Record<string, unknown>;
    artworkAvailable: boolean;
  }>;
  parseJson(value: string): unknown;
}

interface QuoteRow {
  id: string;
  quote_number: string;
  status: 'open' | 'paid' | 'expired' | 'cancelled';
  created_at: string;
  expires_at: string;
  paid_at: string | null;
  cancelled_at: string | null;
  customer_name: string;
  customer_email: string;
  address_line1: string;
  address_line2: string;
  address_city: string;
  address_postcode: string;
  address_country: string;
  notes: string;
  delivery_method: string;
  delivery_cost: number;
  subtotal: number;
  total: number;
  currency: string;
  payment_link_url: string | null;
  mollie_payment_link_id: string | null;
  invoice_number: string | null;
  sale_id: string | null;
  max_return_cost: number | null;
  made_to_order: number;
  emailed_at: string | null;
}

interface QuoteItemRow {
  id: string;
  artwork_slug: string;
  artwork_code: string | null;
  title: string;
  edition_type: 'original' | 'limited' | 'open';
  edition_label: string;
  size_medium: string;
  unit_price: number;
  quantity: number;
  sale_id: string | null;
}

const quoteColumns = `id, quote_number, status, created_at, expires_at, paid_at, cancelled_at,
  customer_name, customer_email, address_line1, address_line2, address_city, address_postcode,
  address_country, notes, delivery_method, delivery_cost, subtotal, total, currency,
  payment_link_url, mollie_payment_link_id, invoice_number, sale_id, max_return_cost, made_to_order, emailed_at`;

const round2 = (value: number) => Math.round(value * 100) / 100;

export function editionLabel(type: string, size: number | null): string {
  if (type === 'limited') return size ? `(LE) Limited Edition of ${size}` : '(LE) Limited Edition';
  if (type === 'open') return '(OE) Open Edition';
  return '(O) Original';
}

function ukDate(iso: string): string {
  const [year, month, day] = iso.slice(0, 10).split('-');
  return `${day}-${month}-${year}`;
}

function text(value: unknown, field: string, max: number, required = true): string {
  if (value === undefined || value === null || value === '') {
    if (required) throw new QuoteError(400, `Enter a valid ${field}.`);
    return '';
  }
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) {
    throw new QuoteError(400, `Enter a valid ${field}.`);
  }
  return value.trim();
}

function parsePrice(value: string): number {
  const amount = Number(value.replace(/,/g, '').replace(/[^\d.]/g, ''));
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new QuoteError(400, 'This artwork has no price set. Add a price to the artwork first.');
  }
  return round2(amount);
}

function quoteNumberFrom(value: unknown): string {
  if (typeof value !== 'string' || !quoteNumberPattern.test(value.trim())) {
    throw new QuoteError(400, 'Enter a valid quote number.');
  }
  return value.trim();
}

export function qrSvg(value: string): string {
  const qr = QRCode.create(value, { errorCorrectionLevel: 'M' });
  const size: number = qr.modules.size;
  const data: Uint8Array = qr.modules.data;
  const margin = 4;
  let path = '';
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (data[y * size + x]) path += `M${x + margin} ${y + margin}h1v1h-1z`;
    }
  }
  const full = size + margin * 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${full} ${full}" width="100%" height="100%" shape-rendering="crispEdges" role="img" aria-label="QR code for the payment link"><rect width="${full}" height="${full}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}

// Expire open quotes past their date. Never touches paid or cancelled quotes, and never touches
// artworks or sales. A quote whose payment is being recorded (paid_at claimed) is skipped.
export async function expireOpenQuotes(env: Env, now = new Date()): Promise<number> {
  const result = await env.DB.prepare(
    `UPDATE quotes SET status = 'expired'
      WHERE status = 'open' AND paid_at IS NULL AND expires_at <= ?`,
  ).bind(now.toISOString()).run();
  return Number(result.meta?.changes || 0);
}

async function loadQuote(env: Env, quoteNumber: string): Promise<{ quote: QuoteRow; items: QuoteItemRow[] }> {
  await expireOpenQuotes(env);
  const quote = await env.DB.prepare(`SELECT ${quoteColumns} FROM quotes WHERE quote_number = ?`)
    .bind(quoteNumber).first<QuoteRow>();
  if (!quote) throw new QuoteError(404, 'Quote not found.');
  const items = await env.DB.prepare(
    `SELECT id, artwork_slug, artwork_code, title, edition_type, edition_label, size_medium, unit_price, quantity, sale_id
       FROM quote_items WHERE quote_id = ? ORDER BY rowid`,
  ).bind(quote.id).all<QuoteItemRow>();
  return { quote, items: items.results };
}

// Mollie Payment Links API. The key only ever comes from the MOLLIE_API_KEY Worker secret.
// A webhook could later call the same mark-as-paid function (markQuotePaid) with the payment link id.
async function createMollieLink(
  env: Env,
  quote: Pick<QuoteRow, 'quote_number' | 'total' | 'currency' | 'expires_at'>,
): Promise<{ ok: true; id: string; url: string } | { ok: false; message: string }> {
  if (!env.MOLLIE_API_KEY) {
    return { ok: false, message: 'Mollie is not configured (the MOLLIE_API_KEY secret is not set). Paste a payment link by hand.' };
  }
  let response: Response;
  try {
    response = await fetch('https://api.mollie.com/v2/payment-links', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.MOLLIE_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: { currency: quote.currency, value: quote.total.toFixed(2) },
        description: quote.quote_number,
        expiresAt: new Date(quote.expires_at).toISOString().replace(/\.\d{3}Z$/, '+00:00'),
      }),
    });
  } catch {
    return { ok: false, message: 'Mollie could not be reached. Try again, or paste a payment link by hand.' };
  }
  if (!response.ok) {
    return { ok: false, message: `Mollie returned an error (HTTP ${response.status}). Check the key and try again, or paste a payment link by hand.` };
  }
  const payload = await response.json().catch(() => null) as
    { id?: string; _links?: { paymentLink?: { href?: string } } } | null;
  const url = payload?._links?.paymentLink?.href;
  if (!payload?.id || typeof url !== 'string' || !url.startsWith('https://')) {
    return { ok: false, message: 'Mollie returned an unexpected response. Paste a payment link by hand.' };
  }
  return { ok: true, id: payload.id, url };
}

async function applyMollieLink(env: Env, quote: QuoteRow): Promise<{ ok: boolean; message: string }> {
  const link = await createMollieLink(env, quote);
  if (!link.ok) return link;
  await env.DB.prepare(
    'UPDATE quotes SET payment_link_url = ?, mollie_payment_link_id = ? WHERE id = ?',
  ).bind(link.url, link.id, quote.id).run();
  return { ok: true, message: 'Mollie payment link created.' };
}

function validateCreate(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new QuoteError(400, 'Enter valid quote details.');
  const body = input as Record<string, unknown>;
  const customerName = text(body.customerName, 'customer name', 200);
  const customerEmail = text(body.customerEmail, 'customer email', 254);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) throw new QuoteError(400, 'Enter a valid customer email.');
  const address = (body.address && typeof body.address === 'object' ? body.address : {}) as Record<string, unknown>;
  const notes = text(body.notes, 'notes', 1000, false);
  const deliveryMethod = body.deliveryMethod;
  if (typeof deliveryMethod !== 'string' || !(deliveryMethods as readonly string[]).includes(deliveryMethod)) {
    throw new QuoteError(400, 'Choose a valid delivery method.');
  }
  const costInput = body.deliveryCost === undefined || body.deliveryCost === null || body.deliveryCost === '' ? 0 : body.deliveryCost;
  if (typeof costInput !== 'number' || !Number.isFinite(costInput) || costInput < 0 || costInput > 100000) {
    throw new QuoteError(400, 'Enter a valid delivery cost.');
  }
  if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > MAX_QUOTE_ITEMS) {
    throw new QuoteError(400, `Choose between 1 and ${MAX_QUOTE_ITEMS} artworks for the quote.`);
  }
  const requested = body.items.map(entry => {
    const record = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
    const slug = record.artworkSlug;
    if (typeof slug !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 120) {
      throw new QuoteError(400, 'Choose a valid artwork.');
    }
    const quantity = record.quantity === undefined ? 1 : record.quantity;
    if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
      throw new QuoteError(400, `Enter a quantity between 1 and ${MAX_QUANTITY}.`);
    }
    return { slug, quantity };
  });
  if (new Set(requested.map(entry => entry.slug)).size !== requested.length) {
    throw new QuoteError(400, 'Each artwork can only appear once on a quote.');
  }
  const returnInput = body.maxReturnCost === undefined || body.maxReturnCost === null || body.maxReturnCost === '' ? null : body.maxReturnCost;
  if (returnInput !== null && (typeof returnInput !== 'number' || !Number.isFinite(returnInput) || returnInput <= 0 || returnInput > 100000)) {
    throw new QuoteError(400, 'Enter a valid estimated maximum return cost.');
  }
  if (body.madeToOrder !== undefined && typeof body.madeToOrder !== 'boolean') {
    throw new QuoteError(400, 'Enter valid quote details.');
  }
  return {
    maxReturnCost: returnInput === null ? null : round2(returnInput),
    madeToOrder: body.madeToOrder === true,
    customerName,
    customerEmail,
    address: {
      line1: text(address.line1, 'address line 1', 200, false),
      line2: text(address.line2, 'address line 2', 200, false),
      city: text(address.city, 'town or city', 120, false),
      postcode: text(address.postcode, 'postcode', 20, false),
      country: text(address.country, 'country', 80, false),
    },
    notes,
    deliveryMethod,
    deliveryCost: round2(costInput),
    requested,
  };
}

async function createQuote(request: Request, env: Env, deps: QuoteDeps): Promise<Response> {
  const input = validateCreate(deps.parseJson(await request.text()));
  // Price, title and edition always come from the artwork data, never from the browser.
  const lines = [];
  for (const { slug, quantity } of input.requested) {
    const artwork = await deps.getArtwork(request, env, slug);
    if (!artwork.available) throw new QuoteError(400, `"${artwork.title}" is not currently available for sale.`);
    const editionType = ['original', 'limited', 'open'].includes(artwork.editionType) ? artwork.editionType : 'original';
    if (editionType !== 'open' && quantity !== 1) {
      throw new QuoteError(400, `"${artwork.title}" can only be added once. Only open editions can have a quantity.`);
    }
    const codeRow = await env.DB.prepare('SELECT artwork_code FROM artwork_codes WHERE artwork_slug = ?')
      .bind(slug).first<{ artwork_code: string }>();
    lines.push({ slug, quantity, artwork, editionType, code: codeRow?.artwork_code || null, unitPrice: parsePrice(artwork.price) });
  }
  const subtotal = round2(lines.reduce((sum, line) => sum + line.unitPrice * line.quantity, 0));

  const now = new Date();
  const expires = new Date(now.getTime() + QUOTE_VALID_DAYS * DAY_MS);
  const id = crypto.randomUUID();
  const total = round2(subtotal + input.deliveryCost);
  // One batch (a transaction): the counter, the quote row and its items move together, so a number is never reused.
  const results = await env.DB.batch([
    env.DB.prepare('UPDATE quote_counter SET last_value = last_value + 1 WHERE id = 1'),
    env.DB.prepare(
      `INSERT INTO quotes
         (id, quote_number, status, created_at, expires_at, customer_name, customer_email,
          address_line1, address_line2, address_city, address_postcode, address_country, notes,
          delivery_method, delivery_cost, subtotal, total, currency, created_by, max_return_cost, made_to_order)
       VALUES (?, 'Q-' || printf('%06d', (SELECT last_value FROM quote_counter WHERE id = 1)), 'open', ?, ?, ?, ?,
               ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'GBP', ?, ?, ?)`,
    ).bind(
      id, now.toISOString(), expires.toISOString(), input.customerName, input.customerEmail,
      input.address.line1, input.address.line2, input.address.city, input.address.postcode, input.address.country,
      input.notes, input.deliveryMethod, input.deliveryCost, subtotal, total, env.ALLOWED_GITHUB_USER_ID || '',
      input.maxReturnCost, input.madeToOrder ? 1 : 0,
    ),
    ...lines.map(line => env.DB.prepare(
      `INSERT INTO quote_items
         (id, quote_id, artwork_slug, artwork_code, title, edition_type, edition_label, size_medium, unit_price, quantity)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      crypto.randomUUID(), id, line.slug, line.code, line.artwork.title, line.editionType,
      editionLabel(line.editionType, line.artwork.editionSize),
      [line.artwork.dimensions, line.artwork.medium].filter(Boolean).join(' \u00b7 '), line.unitPrice, line.quantity,
    )),
  ]);
  if (results.some(result => !result.success)) throw new Error('Could not create the quote.');
  const created = await env.DB.prepare(`SELECT ${quoteColumns} FROM quotes WHERE id = ?`).bind(id).first<QuoteRow>();
  if (!created) throw new Error('Could not create the quote.');
  const paymentLink = await applyMollieLink(env, created);
  const { quote, items } = await loadQuote(env, created.quote_number);
  return Response.json({ quote, items, paymentLink }, { status: 201 });
}

async function listQuotes(env: Env, url: URL): Promise<Response> {
  await expireOpenQuotes(env);
  const page = Number(url.searchParams.get('page') || 1);
  const perPage = Number(url.searchParams.get('per_page') || 50);
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(perPage) || perPage < 1 || perPage > 100) {
    throw new QuoteError(400, 'Enter valid quotes pagination values.');
  }
  const { results } = await env.DB.prepare(
    `SELECT ${quoteColumns},
            (SELECT title FROM quote_items WHERE quote_id = quotes.id LIMIT 1) AS item_title,
            (SELECT artwork_code FROM quote_items WHERE quote_id = quotes.id LIMIT 1) AS item_code,
            (SELECT COUNT(*) FROM quote_items WHERE quote_id = quotes.id) AS item_count
       FROM quotes ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
  ).bind(perPage, (page - 1) * perPage).all();
  const count = await env.DB.prepare('SELECT COUNT(*) AS total FROM quotes').first<{ total: number }>();
  return Response.json({ quotes: results, page, perPage, total: Number(count?.total || 0) });
}

async function cancelQuote(env: Env, quoteNumber: string): Promise<Response> {
  const { quote } = await loadQuote(env, quoteNumber);
  if (quote.status === 'paid') throw new QuoteError(409, 'A paid quote cannot be cancelled. Cancel the sale instead.');
  if (quote.status !== 'cancelled') {
    await env.DB.prepare(
      `UPDATE quotes SET status = 'cancelled', cancelled_at = ?
        WHERE id = ? AND status IN ('open', 'expired') AND paid_at IS NULL`,
    ).bind(new Date().toISOString(), quote.id).run();
  }
  return Response.json(await loadQuote(env, quoteNumber));
}

async function reopenQuote(env: Env, quoteNumber: string): Promise<Response> {
  const { quote } = await loadQuote(env, quoteNumber);
  if (quote.status === 'paid') throw new QuoteError(409, 'A paid quote cannot be reopened.');
  if (quote.status === 'open') throw new QuoteError(409, 'This quote is already open.');
  const now = new Date();
  const expires = new Date(now.getTime() + QUOTE_VALID_DAYS * DAY_MS).toISOString();
  // The old Mollie link expires with the old date, so it is cleared and a new one is requested.
  // A hand-pasted link is kept.
  await env.DB.prepare(
    `UPDATE quotes SET status = 'open', expires_at = ?, cancelled_at = NULL,
            payment_link_url = CASE WHEN mollie_payment_link_id IS NOT NULL THEN NULL ELSE payment_link_url END,
            mollie_payment_link_id = NULL
      WHERE id = ? AND status IN ('expired', 'cancelled')`,
  ).bind(expires, quote.id).run();
  const reopened = (await loadQuote(env, quoteNumber)).quote;
  const paymentLink = await applyMollieLink(env, reopened);
  return Response.json({ ...(await loadQuote(env, quoteNumber)), paymentLink });
}

async function setPaymentLink(env: Env, quoteNumber: string, input: Record<string, unknown>) {
  const { quote } = await loadQuote(env, quoteNumber);
  if (quote.status !== 'open') throw new QuoteError(409, 'Only an open quote can have its payment link changed.');
  let paymentLink: { ok: boolean; message: string };
  if (input.url === undefined || input.url === null || input.url === '') {
    paymentLink = await applyMollieLink(env, quote);
  } else {
    let parsed: URL | null = null;
    try {
      parsed = typeof input.url === 'string' && input.url.length <= 500 ? new URL(input.url.trim()) : null;
    } catch {
      parsed = null;
    }
    if (!parsed || parsed.protocol !== 'https:') throw new QuoteError(400, 'Enter a valid payment link starting with https://.');
    await env.DB.prepare('UPDATE quotes SET payment_link_url = ?, mollie_payment_link_id = NULL WHERE id = ?')
      .bind(parsed.toString(), quote.id).run();
    paymentLink = { ok: true, message: 'Payment link saved.' };
  }
  return Response.json({ ...(await loadQuote(env, quoteNumber)), paymentLink });
}

// Marks a quote as paid by creating the sale through the shared createSale code path,
// then the invoice number. Safe to repeat: the paid_at claim means only one caller proceeds.
export async function markQuotePaid(
  request: Request,
  env: Env,
  deps: QuoteDeps,
  quoteNumber: string,
): Promise<Response> {
  const loaded = await loadQuote(env, quoteNumber);
  const { quote } = loaded;
  const saleNote = `Quote ${quote.quote_number}`;
  if (quote.status === 'paid') {
    return Response.json({ ...loaded, alreadyPaid: true });
  }
  if (quote.status !== 'open') {
    throw new QuoteError(409, `This quote is ${quote.status}. Reopen it before marking it as paid.`);
  }
  // Only one caller can hold the claim. A claim older than CLAIM_TIMEOUT_MS is treated as a crashed
  // attempt and may be taken over (completePayment resumes from the sales already recorded);
  // a fresh claim means another request is still working, so this one stops.
  const now = Date.now();
  const claim = await env.DB.prepare(
    `UPDATE quotes SET paid_at = ? WHERE id = ? AND status = 'open' AND (paid_at IS NULL OR paid_at < ?)`,
  ).bind(new Date(now).toISOString(), quote.id, new Date(now - CLAIM_TIMEOUT_MS).toISOString()).run();
  if (!Number(claim.meta?.changes || 0)) {
    throw new QuoteError(409, 'This quote is already being marked as paid. Reload and check its status.');
  }
  return completePayment(request, env, deps, quote, loaded.items, true);
}

// One sale per artwork through the shared createSale path, then ONE invoice number shared by all of them.
async function completePayment(
  request: Request,
  env: Env,
  deps: QuoteDeps,
  quote: QuoteRow,
  items: QuoteItemRow[],
  fresh: boolean,
): Promise<Response> {
  const saleNote = `Quote ${quote.quote_number}`;
  const sales: { id: string; sale_number: string }[] = [];
  const availability: { slug: string; artworkAvailable: boolean }[] = [];
  const createdIds: string[] = [];
  const itemTypeOf = (item: QuoteItemRow): CertificateType =>
    item.edition_type === 'limited' ? 'limited_edition' : item.edition_type === 'open' ? 'open_edition' : 'original';

  // Sales already recorded for this quote (an earlier attempt may have stopped part way).
  const recorded = new Map<string, { id: string; sale_number: string }[]>();
  for (const item of items) {
    if (recorded.has(item.artwork_slug)) continue;
    const { results } = await env.DB.prepare('SELECT id, sale_number FROM sales WHERE notes = ? AND artwork_slug = ? ORDER BY rowid')
      .bind(saleNote, item.artwork_slug).all<{ id: string; sale_number: string }>();
    recorded.set(item.artwork_slug, results);
  }

  // All-or-nothing, step 1: check every missing item before creating anything, and name the item that fails.
  for (const item of items) {
    const missing = item.quantity - (recorded.get(item.artwork_slug)?.length || 0);
    if (missing <= 0) continue;
    const artwork = await deps.getArtwork(request, env, item.artwork_slug);
    if (!artwork.available) {
      throw new QuoteError(409, `"${item.title}" is no longer available, so nothing was created. Cancel the quote or remove that artwork.`);
    }
    if (item.edition_type === 'original') {
      const sold = await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM sales WHERE artwork_slug = ? AND item_type = 'original' AND status = 'active'`,
      ).bind(item.artwork_slug).first<{ n: number }>();
      if (Number(sold?.n || 0) > 0) throw new QuoteError(409, `"${item.title}" has already been sold, so nothing was created.`);
    }
    if (item.edition_type === 'limited') {
      const sold = await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM sales WHERE artwork_slug = ? AND item_type = 'limited_edition' AND status = 'active'`,
      ).bind(item.artwork_slug).first<{ n: number }>();
      if (Number(sold?.n || 0) + missing > Number(artwork.editionSize || 0)) {
        throw new QuoteError(409, `Every edition number for "${item.title}" is already sold, so nothing was created.`);
      }
    }
  }

  // Step 2: create the sales. If one still fails, remove what this attempt created so nothing is left half done.
  try {
    for (const item of items) {
      for (let unit = 0; unit < item.quantity; unit++) {
        const existing = recorded.get(item.artwork_slug)?.[unit];
        if (existing) {
          sales.push(existing);
          continue;
        }
        let editionNumber: number | null = null;
        if (item.edition_type === 'limited') {
          // Same rule the sale form uses: the lowest edition number not yet sold.
          const artwork = await deps.getArtwork(request, env, item.artwork_slug);
          const sold = await env.DB.prepare(
            `SELECT edition_number FROM sales
              WHERE artwork_slug = ? AND item_type = 'limited_edition' AND status = 'active'`,
          ).bind(item.artwork_slug).all<{ edition_number: number }>();
          const taken = new Set(sold.results.map(row => row.edition_number));
          for (let n = 1; n <= Number(artwork.editionSize || 0); n++) {
            if (!taken.has(n)) { editionNumber = n; break; }
          }
          if (editionNumber === null) throw new QuoteError(409, `Every edition number for "${item.title}" is already sold.`);
        }
        let created: Awaited<ReturnType<QuoteDeps['createSale']>>;
        try {
          created = await deps.createSale(request, env, {
            artworkSlug: item.artwork_slug,
            itemType: itemTypeOf(item),
            editionNumber,
            buyerName: quote.customer_name,
            buyerEmail: quote.customer_email,
            saleDate: new Date().toISOString().slice(0, 10),
            price: item.unit_price,
            // Delivery is counted once, on the first sale.
            delivery: sales.length === 0 ? quote.delivery_cost : 0,
            currency: quote.currency,
            notes: saleNote,
          });
        } catch (error) {
          throw new QuoteError(409, `Could not record "${item.title}": ${error instanceof Error ? error.message : 'unknown error'}. Nothing was created.`);
        }
        const sale = { id: String(created.inserted.id), sale_number: String(created.inserted.sale_number) };
        createdIds.push(sale.id);
        sales.push(sale);
        availability.push({ slug: item.artwork_slug, artworkAvailable: created.artworkAvailable });
      }
    }
  } catch (error) {
    for (const id of createdIds) {
      await env.DB.batch([
        env.DB.prepare('DELETE FROM sales_audit_log WHERE sale_id = ?').bind(id),
        env.DB.prepare('DELETE FROM sales WHERE id = ?').bind(id),
      ]);
    }
    await env.DB.prepare('UPDATE quotes SET paid_at = NULL WHERE id = ? AND status = \'open\'').bind(quote.id).run();
    throw error;
  }
  let cursor = 0;
  for (const item of items) {
    await env.DB.prepare('UPDATE quote_items SET sale_id = ? WHERE id = ?').bind(sales[cursor].id, item.id).run();
    cursor += item.quantity;
  }

  const invoiceNumber = await ensureInvoiceNumber(env.DB, sales[0].sale_number);
  for (const sale of sales.slice(1)) {
    await env.DB.prepare('UPDATE sales SET invoice_number = ? WHERE id = ?').bind(invoiceNumber, sale.id).run();
  }
  await env.DB.prepare(
    `UPDATE quotes SET status = 'paid', paid_at = COALESCE(paid_at, ?), sale_id = ?, invoice_number = ?
      WHERE id = ? AND status = 'open'`,
  ).bind(new Date().toISOString(), sales[0].id, invoiceNumber, quote.id).run();
  const loaded = await loadQuote(env, quote.quote_number);
  return Response.json({
    ...loaded,
    sale: { id: sales[0].id, sale_number: sales[0].sale_number, invoice_number: invoiceNumber },
    sales,
    availability,
    alreadyPaid: !(fresh || createdIds.length > 0),
  }, { status: fresh || createdIds.length > 0 ? 201 : 200 });
}

function renderQuote(env: Env, quote: QuoteRow, quoteItems: QuoteItemRow[]) {
  // Each unit is its own row, exactly as the paid invoice lists one sale per unit.
  const items = quoteItems.flatMap(entry => Array.from({ length: entry.quantity }, () => entry));
  const item = items[0];
  const sale: ReceiptSale = {
    sale_number: quote.quote_number,
    artwork_slug: item.artwork_slug,
    item_type: item.edition_type === 'limited' ? 'limited_edition' : item.edition_type === 'open' ? 'open_edition' : 'original',
    edition_number: null,
    buyer_name: quote.customer_name,
    buyer_email: quote.customer_email,
    sale_date: quote.created_at.slice(0, 10),
    price: item.unit_price,
    delivery: quote.delivery_cost,
    currency: quote.currency,
    notes: '',
    status: quote.status === 'cancelled' ? 'cancelled' : 'active',
    invoice_number: quote.quote_number,
    return_cost: quote.max_return_cost,
    no_cancel: quote.made_to_order,
    extra_items: items.slice(1).map(extra => ({
      title: extra.title,
      type: (extra.edition_type === 'limited' ? 'limited_edition' : extra.edition_type === 'open' ? 'open_edition' : 'original') as ReceiptExtraItem['type'],
      price: extra.unit_price,
      detailLines: [extra.artwork_code, extra.edition_label, extra.size_medium].filter((line): line is string => Boolean(line)),
    })),
  };
  return renderReceipt(sale, {
    title: item.title,
    editionSize: null,
    code: item.artwork_code,
    editionLabel: item.edition_label,
    sizeMedium: item.size_medium,
  }, env, false, {
    validUntil: ukDate(quote.expires_at),
    paymentLinkUrl: quote.payment_link_url,
    qrSvg: quote.payment_link_url ? qrSvg(quote.payment_link_url) : null,
    expired: quote.status === 'expired',
  });
}

function requireSellerSettings(env: Env) {
  const missing = (['SELLER_NAME', 'SELLER_WEBSITE', 'SELLER_EMAIL'] as const).filter(name => !env[name]?.trim());
  if (missing.length) throw new QuoteError(409, `Quote seller settings missing: ${missing.join(', ')}.`);
}

async function quoteDocument(env: Env, quoteNumber: string): Promise<Response> {
  requireSellerSettings(env);
  const { quote, items } = await loadQuote(env, quoteNumber);
  const document = renderQuote(env, quote, items);
  return new Response(document.html, {
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });
}

// Sends the quote with the same Resend call, key and sender as the invoice email (index.ts handleReceipt).
// The quote is only marked as emailed after Resend confirms.
async function emailQuote(env: Env, quoteNumber: string): Promise<Response> {
  requireSellerSettings(env);
  const { quote, items } = await loadQuote(env, quoteNumber);
  if (quote.status === 'cancelled') throw new QuoteError(409, 'A cancelled quote cannot be emailed.');
  const recipient = quote.customer_email.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) throw new QuoteError(400, 'Enter a valid customer email on the quote.');
  if (!env.RESEND_API_KEY || !env.RECEIPT_FROM_ADDRESS) {
    return Response.json({ error: 'Email is not configured (RESEND_API_KEY / RECEIPT_FROM_ADDRESS).' }, { status: 503 });
  }
  const document = renderQuote(env, quote, items);
  let response: Response;
  try {
    response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: env.RECEIPT_FROM_ADDRESS,
        to: [recipient],
        ...(env.RECEIPT_REPLY_TO?.trim() ? { reply_to: env.RECEIPT_REPLY_TO.trim() } : {}),
        subject: `Quote ${quote.quote_number}`,
        html: document.html,
        text: document.text,
      }),
    });
  } catch {
    return Response.json({ error: 'The email could not be sent: the email provider could not be reached. Nothing was marked as sent.' }, { status: 502 });
  }
  if (!response.ok) {
    const detail = await response.json().catch(() => null) as { name?: string } | null;
    const limit = response.status === 429 || detail?.name === 'daily_quota_exceeded' || detail?.name === 'rate_limit_exceeded';
    return Response.json({
      error: limit
        ? 'The daily email limit has been reached (100 emails a day on the free plan). Try again tomorrow or use "Open in my mail app". Nothing was marked as sent.'
        : `The email provider rejected the message (HTTP ${response.status}). Nothing was marked as sent.`,
      limitReached: limit,
    }, { status: limit ? 429 : 502 });
  }
  const emailedAt = new Date().toISOString();
  try {
    await env.DB.prepare('UPDATE quotes SET emailed_at = ? WHERE id = ?').bind(emailedAt, quote.id).run();
  } catch {
    return Response.json({ error: 'The email was sent, but its record could not be saved. Check before sending again.' }, { status: 500 });
  }
  return Response.json({ ok: true, emailedAt });
}

export async function handleQuoteRequest(
  request: Request,
  env: Env,
  path: string,
  deps: QuoteDeps,
): Promise<Response> {
  const url = new URL(request.url);
  try {
    if (path === '/api/admin/quotes' && request.method === 'GET') return await listQuotes(env, url);
    if (path === '/api/admin/quotes' && request.method === 'POST') return await createQuote(request, env, deps);

    let input: Record<string, unknown> = {};
    if (request.method === 'POST') {
      const body = deps.parseJson(await request.text());
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new QuoteError(400, 'Enter valid quote details.');
      input = body as Record<string, unknown>;
    }
    const quoteNumber = quoteNumberFrom(request.method === 'GET' ? url.searchParams.get('quoteNumber') : input.quoteNumber);

    if (request.method === 'GET' && path === '/api/admin/quotes/detail') {
      return Response.json(await loadQuote(env, quoteNumber));
    }
    if (request.method === 'GET' && path === '/api/admin/quotes/document') return await quoteDocument(env, quoteNumber);
    if (request.method === 'GET' && path === '/api/admin/quotes/qr') {
      const { quote } = await loadQuote(env, quoteNumber);
      if (!quote.payment_link_url) throw new QuoteError(404, 'This quote has no payment link yet.');
      return new Response(qrSvg(quote.payment_link_url), {
        headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
      });
    }
    if (request.method === 'POST' && path === '/api/admin/quotes/email') return await emailQuote(env, quoteNumber);
    if (request.method === 'POST' && path === '/api/admin/quotes/cancel') return await cancelQuote(env, quoteNumber);
    if (request.method === 'POST' && path === '/api/admin/quotes/reopen') return await reopenQuote(env, quoteNumber);
    if (request.method === 'POST' && path === '/api/admin/quotes/payment-link') {
      return await setPaymentLink(env, quoteNumber, input);
    }
    if (request.method === 'POST' && path === '/api/admin/quotes/paid') {
      return await markQuotePaid(request, env, deps, quoteNumber);
    }
    return Response.json({ error: 'Not found.' }, { status: 404 });
  } catch (error) {
    if (error instanceof QuoteError) return Response.json({ error: error.message }, { status: error.status });
    throw error;
  }
}
