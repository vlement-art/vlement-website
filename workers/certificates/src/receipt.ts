import { VAA_LOGO_DATA_URI } from './invoice-logo';
import type { CertificateType, Env } from './types';

export interface ReceiptSale {
  sale_number: string;
  artwork_slug: string;
  item_type: CertificateType;
  edition_number: number | null;
  buyer_name: string;
  buyer_email: string | null;
  sale_date: string;
  price: number;
  delivery?: number;
  currency: string;
  notes: string;
  status: 'active' | 'cancelled';
  invoice_number?: string | null;
  quote_number?: string | null;
  // From the quote this invoice came from (null/absent for sales recorded directly).
  return_cost?: number | null;
  no_cancel?: number | boolean | null;
  // Further artworks on the same combined invoice/quote (the sale itself is the first item).
  extra_items?: ReceiptExtraItem[];
}

export interface ReceiptExtraItem {
  title: string;
  type: CertificateType;
  price: number;
  detailLines: string[];
}

export const ITEM_TYPE_LABELS: Record<CertificateType, string> = {
  original: 'Original',
  limited_edition: 'Limited edition',
  open_edition: 'Open edition',
};

export interface ReceiptArtwork {
  title: string;
  editionSize: number | null;
  // Only set for quotes: the snapshot stored on the quote item.
  code?: string | null;
  editionLabel?: string;
  sizeMedium?: string;
}

export interface QuoteDocument {
  validUntil: string;
  paymentLinkUrl: string | null;
  qrSvg: string | null;
  expired?: boolean;
}

export const QUOTE_TERMS = ['Quote valid for 7 days. Prices in GBP.'];

export const CANCEL_HEADING = 'Changed your mind?';
export const CANCEL_BODY = 'You can cancel within 14 days of receiving your goods and send them back within a further 14 days. You pay the return postage. We refund the price and the standard delivery charge within 14 days of receiving the goods back (or proof of posting).';
export const WITHDRAWAL_TITLE = 'Withdrawal form (complete and send this only if you want to cancel)';
export const WITHDRAWAL_FIELDS = [
  'I give notice that I cancel my contract of sale of:',
  'Ordered on / received on:',
  'Name:',
  'Address:',
  'Signature (if on paper):',
];
export const PRIVACY_NOTE = 'We use your details only to prepare and manage this quote and any resulting order. They are kept securely and never sold. See our Privacy Policy for your rights, including how to complain to the ICO.';

// Cancellation wording shared by the HTML, text and PDF renderers. Null when the quote was made to the customer's specification.
export function cancellationContent(sale: ReceiptSale, env: Env) {
  if (sale.no_cancel) return null;
  const returnCost = Number(sale.return_cost) > 0
    ? `Estimated maximum return cost: ${new Intl.NumberFormat('en-GB', { style: 'currency', currency: sale.currency }).format(Number(sale.return_cost))}`
    : null;
  const address = env.SELLER_ADDRESS?.trim() || '';
  const to = 'To: ' + [env.SELLER_NAME, address, env.SELLER_EMAIL].filter(Boolean).join(', ');
  return { returnCost, to };
}

export function privacyUrl(env: Env): string {
  return `${(env.SELLER_WEBSITE || 'https://vlement.com').replace(/\/+$/, '')}/privacy`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char] || char);
}

// Renders an invoice, or (when `quote` is given) the matching quote document with the same layout.
export function renderReceipt(
  sale: ReceiptSale,
  artwork: ReceiptArtwork,
  env: Env,
  includeNotes = false,
  quote?: QuoteDocument,
): { html: string; text: string } {
  const heading = quote ? 'Quote' : 'Invoice';
  const extras = sale.extra_items || [];
  const type = [...new Set([sale.item_type, ...extras.map(item => item.type)])]
    .map(value => ITEM_TYPE_LABELS[value]).join(', ');
  const rowType = ITEM_TYPE_LABELS[sale.item_type];
  const money = new Intl.NumberFormat('en-GB', { style: 'currency', currency: sale.currency });
  const delivery = Number(sale.delivery) || 0;
  const total = money.format(sale.price + extras.reduce((sum, item) => sum + item.price, 0) + delivery);
  const [year, month, day] = sale.sale_date.split('-');
  const saleDate = `${day}-${month}-${year}`;
  const invoiceNumber = sale.invoice_number || sale.sale_number;
  const title = artwork.title || sale.artwork_slug;
  const edition = quote
    ? (artwork.editionLabel || '')
    : sale.item_type === 'limited_edition'
      ? (artwork.editionSize
        ? `Edition ${sale.edition_number} of ${artwork.editionSize}`
        : `Edition ${sale.edition_number}`)
      : '';
  const detailLines = quote
    ? [artwork.code ? `Code ${artwork.code}` : '', edition, artwork.sizeMedium || ''].filter(Boolean)
    : edition ? [edition] : [];
  const quoteReference = !quote && sale.quote_number ? `Quote reference: ${sale.quote_number}` : '';
  const notes = includeNotes && sale.notes ? sale.notes : '';
  const seller = [env.SELLER_NAME, env.SELLER_WEBSITE, env.SELLER_EMAIL, env.SELLER_ADDRESS]
    .filter((value): value is string => Boolean(value?.trim()));
  const cancelled = sale.status === 'cancelled';
  const label = 'font-size:10px;letter-spacing:1.5px;text-transform:uppercase;color:#7b8794;margin:0 0 6px';
  const cell = 'padding:14px 16px;border-bottom:1px solid #e4e7eb;vertical-align:top';
  const itemRow = (name: string, lines: string[], typeLabel: string, amount: number) =>
    `<tr style="background:#f5f7fa"><td style="${cell}"><strong>${escapeHtml(name)}</strong>${lines.map(line => `<br><span style="color:#7b8794;font-size:12px">${escapeHtml(line)}</span>`).join('')}</td><td style="${cell}">${escapeHtml(typeLabel)}</td><td style="${cell};text-align:right">${escapeHtml(money.format(amount))}</td></tr>`;
  const itemRows = itemRow(title, detailLines, rowType, sale.price)
    + extras.map(item => itemRow(item.title, item.detailLines, ITEM_TYPE_LABELS[item.type], item.price)).join('');
  const logo = VAA_LOGO_DATA_URI
    ? `<td style="vertical-align:middle;padding-right:14px"><img src="${VAA_LOGO_DATA_URI}" alt="Visual Artists Association logo" style="width:46mm;height:auto;display:block"></td>`
    : '';
  const metaCell = (name: string, value: string, width: number) =>
    `<td style="vertical-align:top;width:${width}%"><p style="${label}">${name}</p><p style="font-size:15px;margin:0">${escapeHtml(value)}</p></td>`;
  const metaRow = quote
    ? metaCell('Billed to', sale.buyer_name, 31) + metaCell('Quote date', saleDate, 23)
      + metaCell('Valid until', quote.validUntil, 23) + metaCell('Item type', type, 23)
    : metaCell('Billed to', sale.buyer_name, 40) + metaCell('Date of sale', saleDate, 30) + metaCell('Item type', type, 30);
  const closing = quote
    ? `<p style="${label}">Payment</p>
${quote.expired ? '<p style="margin:0 0 12px;font-size:13px;font-weight:bold">This quote has expired.</p>' : ''}${quote.paymentLinkUrl
    ? `<table role="presentation" style="border-collapse:collapse"><tr>${quote.qrSvg ? `<td style="vertical-align:top;padding-right:18px"><div style="width:34mm;height:34mm">${quote.qrSvg}</div></td>` : ''}<td style="vertical-align:top;font-size:13px;line-height:1.6"><p style="margin:0 0 4px">Pay securely online:</p><p style="margin:0;word-break:break-all"><a href="${escapeHtml(quote.paymentLinkUrl)}" style="color:#2f4858">${escapeHtml(quote.paymentLinkUrl)}</a></p></td></tr></table>`
    : '<p style="margin:0;font-size:13px">A payment link will be sent separately.</p>'}
<div style="margin:28px 0 0;font-size:11px;line-height:1.6;color:#52606d">${QUOTE_TERMS.map(line => `<p style="margin:0 0 6px">${escapeHtml(line)}</p>`).join('')}</div>`
    : '<p style="margin:48px 0 0;font-size:15px;font-style:italic">Thank you for your purchase.</p>';
  const cancel = cancellationContent(sale, env);
  const small = 'font-size:11px;line-height:1.6;color:#52606d';
  const legalHtml = `${cancel ? `<div style="margin:28px 0 0;${small}"><p style="${label}">${CANCEL_HEADING}</p><p style="margin:0 0 6px">${escapeHtml(CANCEL_BODY)}</p>${cancel.returnCost ? `<p style="margin:0 0 6px;font-weight:bold">${escapeHtml(cancel.returnCost)}</p>` : ''}</div>
<div style="margin:16px 0 0;padding:12px 14px;border:1px solid #e4e7eb;${small};page-break-inside:avoid"><p style="margin:0 0 6px;font-weight:bold">${escapeHtml(WITHDRAWAL_TITLE)}</p><p style="margin:0 0 6px">${escapeHtml(cancel.to)}</p>${WITHDRAWAL_FIELDS.map(line => `<p style="margin:0 0 6px">${escapeHtml(line)} ______________________</p>`).join('')}</div>` : ''}${quote ? `<p style="margin:16px 0 0;${small}">${escapeHtml(PRIVACY_NOTE).replace('Privacy Policy', `<a href="${escapeHtml(privacyUrl(env))}" style="color:#2f4858">Privacy Policy</a>`)}</p>` : ''}`;
  const legalText = [
    ...(cancel ? ['', CANCEL_HEADING, CANCEL_BODY, ...(cancel.returnCost ? [cancel.returnCost] : []),
      '', WITHDRAWAL_TITLE, cancel.to, ...WITHDRAWAL_FIELDS.map(line => `${line} ______________________`)] : []),
    ...(quote ? ['', `${PRIVACY_NOTE} ${privacyUrl(env)}`] : []),
  ];
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${heading}_${escapeHtml(invoiceNumber)}</title><style>@page { size: A4; margin: 0 } html, body { margin: 0; padding: 0 } body { -webkit-print-color-adjust: exact; print-color-adjust: exact }</style></head>
<body style="margin:0;background:#fff;color:#1f2933;font-family:Helvetica,Arial,sans-serif">
<div style="max-width:210mm;min-height:297mm;margin:0 auto;box-sizing:border-box;background:#fff">
<div style="height:28px;background:#2f4858"></div>
<div style="padding:44px 56px 40px">
<table role="presentation" style="border-collapse:collapse;width:100%"><tr>
<td style="vertical-align:top"><h1 style="font-size:40px;font-weight:700;letter-spacing:2px;margin:0;color:#1f2933">${heading.toUpperCase()}</h1>${cancelled ? '<p style="font-size:14px;font-weight:bold;color:#7b8794;margin:8px 0 0">CANCELLED</p>' : ''}</td>
<td style="vertical-align:top;text-align:right"><p style="${label}">${heading} number</p><p style="font-size:18px;font-weight:700;margin:0">${escapeHtml(invoiceNumber)}</p>${quoteReference ? `<p style="font-size:12px;color:#7b8794;margin:6px 0 0">${escapeHtml(quoteReference)}</p>` : ''}</td>
</tr></table>
<div style="border-top:1px solid #e4e7eb;margin:28px 0"></div>
<table role="presentation" style="border-collapse:collapse;width:100%"><tr>
${metaRow}
</tr></table>
<table role="presentation" style="border-collapse:collapse;width:100%;margin-top:36px;font-size:14px">
<tr style="background:#2f4858;color:#fff"><th style="padding:12px 16px;text-align:left;font-size:11px;letter-spacing:1.5px">DESCRIPTION</th><th style="padding:12px 16px;text-align:left;font-size:11px;letter-spacing:1.5px">TYPE</th><th style="padding:12px 16px;text-align:right;font-size:11px;letter-spacing:1.5px">AMOUNT</th></tr>
${itemRows}
<tr style="background:#fff"><td style="${cell}">Delivery</td><td style="${cell}"></td><td style="${cell};text-align:right">${escapeHtml(money.format(delivery))}</td></tr>
</table>
${notes ? `<p style="margin:16px 0 0;font-size:12px;color:#7b8794;white-space:pre-wrap">Notes: ${escapeHtml(notes)}</p>` : ''}
<table role="presentation" style="border-collapse:collapse;width:100%;margin-top:24px"><tr><td style="text-align:right"><p style="${label}">Total due</p><p style="font-size:30px;font-weight:700;color:#2f4858;margin:0">${escapeHtml(total)}</p></td></tr></table>
<div style="border-top:1px solid #e4e7eb;margin:48px 0 28px"></div>
<p style="${label}">Seller</p>
<p style="margin:0;font-size:14px;line-height:1.7;white-space:pre-wrap">${seller.map(escapeHtml).join('<br>')}</p>
<div style="margin-top:${quote ? 32 : 0}px">${closing}${legalHtml}</div>
<div style="border-top:1px solid #e4e7eb;margin:48px 0 20px"></div>
<table role="presentation" style="border-collapse:collapse"><tr>${logo}<td style="font-size:11px;color:#7b8794;vertical-align:middle">Member of the Visual Artists Association</td></tr></table>
</div></div></body></html>`;
  const text = [
    heading.toUpperCase(), ...(cancelled ? ['CANCELLED'] : []),
    `${heading} number: ${invoiceNumber}`,
    ...(quoteReference ? [quoteReference] : []),
    `Billed to: ${sale.buyer_name}`,
    `${quote ? 'Quote date' : 'Date of sale'}: ${saleDate}`,
    ...(quote ? [`Valid until: ${quote.validUntil}`] : []),
    `Item type: ${type}`,
    '', `${title}${detailLines.length ? ` (${detailLines.join(', ')})` : ''}: ${money.format(sale.price)}`,
    ...extras.map(item => `${item.title}${item.detailLines.length ? ` (${item.detailLines.join(', ')})` : ''}: ${money.format(item.price)}`),
    `Delivery: ${money.format(delivery)}`,
    `Total due: ${total}`,
    ...(notes ? ['', `Notes: ${notes}`] : []),
    '', 'Seller', ...seller,
    ...(quote
      ? ['', ...(quote.paymentLinkUrl ? [`Pay online: ${quote.paymentLinkUrl}`] : ['A payment link will be sent separately.']), '', ...QUOTE_TERMS]
      : ['', 'Thank you for your purchase.']),
    ...legalText,
    '', 'Member of the Visual Artists Association',
  ].join('\n');
  return { html, text };
}
