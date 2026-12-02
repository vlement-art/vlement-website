-- Quotes: enquiry -> quote (payment link, valid 7 days) -> paid -> existing sale + invoice.
CREATE TABLE quotes (
  id TEXT PRIMARY KEY,
  quote_number TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid', 'expired', 'cancelled')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  paid_at TEXT,
  cancelled_at TEXT,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  address_line1 TEXT NOT NULL DEFAULT '',
  address_line2 TEXT NOT NULL DEFAULT '',
  address_city TEXT NOT NULL DEFAULT '',
  address_postcode TEXT NOT NULL DEFAULT '',
  address_country TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  delivery_method TEXT NOT NULL CHECK (delivery_method IN ('uk_print', 'original', 'international', 'other')),
  delivery_cost REAL NOT NULL DEFAULT 0 CHECK (delivery_cost >= 0),
  subtotal REAL NOT NULL CHECK (subtotal >= 0),
  total REAL NOT NULL CHECK (total >= 0),
  currency TEXT NOT NULL DEFAULT 'GBP' CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
  payment_link_url TEXT,
  mollie_payment_link_id TEXT,
  invoice_number TEXT,
  sale_id TEXT REFERENCES sales(id),
  created_by TEXT NOT NULL
);
CREATE INDEX quotes_by_status ON quotes (status, expires_at);

CREATE TABLE quote_items (
  id TEXT PRIMARY KEY,
  quote_id TEXT NOT NULL REFERENCES quotes(id),
  artwork_slug TEXT NOT NULL,
  artwork_code TEXT,
  title TEXT NOT NULL,
  edition_type TEXT NOT NULL CHECK (edition_type IN ('original', 'limited', 'open')),
  edition_label TEXT NOT NULL,
  size_medium TEXT NOT NULL DEFAULT '',
  unit_price REAL NOT NULL CHECK (unit_price >= 0),
  quantity INTEGER NOT NULL DEFAULT 1 CHECK (quantity >= 1),
  sale_id TEXT REFERENCES sales(id)
);
CREATE INDEX quote_items_by_quote ON quote_items (quote_id);

-- A combined invoice covers several sales (one per artwork), so they share one invoice number.
-- Uniqueness is still guaranteed by the invoice counter.
DROP INDEX idx_sales_invoice_number;
CREATE INDEX idx_sales_invoice_number ON sales(invoice_number) WHERE invoice_number IS NOT NULL;

-- Two different quotes can never hold the same invoice number.
CREATE UNIQUE INDEX quotes_invoice_number ON quotes(invoice_number) WHERE invoice_number IS NOT NULL;

-- A single counter row; the first quote is Q-000389. Numbers are never reused.
CREATE TABLE quote_counter (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_value INTEGER NOT NULL
);
INSERT INTO quote_counter (id, last_value) VALUES (1, 388);
