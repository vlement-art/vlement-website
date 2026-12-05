(() => {
  const DELIVERY = {
    uk_print: { label: 'UK print (flat rate)', cost: 6.75 },
    original: { label: 'Original (by quote)', cost: 0 },
    international: { label: 'International (by quote)', cost: 0 },
    other: { label: 'Other', cost: 0 }
  };
  const EDITION = { original: '(O) Original', limited: '(LE) Limited Edition', open: '(OE) Open Edition' };
  let artworks = [];
  let codes = new Map();
  let status;
  let listBox;
  let detailBox;
  let formBox;

  const element = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  };

  function setStatus(message, kind = 'info') {
    status.textContent = message;
    status.className = `status-banner ${kind}`;
    status.hidden = !message;
  }

  async function apiRequest(path, options = {}, responseType = 'json') {
    const base = window.CERTIFICATES_API_URL;
    if (!base) throw new Error('Quotes are not configured until the certificate Worker URL is set.');
    const token = window.VlementAdmin?.getToken();
    if (!token) throw new Error('Sign in again before managing quotes.');
    let response;
    try {
      response = await fetch(`${base}${path}`, {
        ...options,
        cache: 'no-store',
        headers: {
          Authorization: `Bearer ${token}`,
          ...(options.body ? { 'Content-Type': 'application/json' } : {}),
          ...options.headers
        }
      });
    } catch {
      throw new Error('Could not reach the quotes service. Check the connection and try again.');
    }
    const payload = response.ok && responseType === 'text'
      ? await response.text()
      : await response.json().catch(() => ({}));
    if (response.status === 401) throw new Error('Your GitHub sign-in is missing or expired. Sign out and sign in again.');
    if (response.status === 403) throw new Error('The certificate Worker rejected this GitHub account. Check its allowed user ID and repository write access.');
    if (response.status === 503) throw new Error(payload.error || 'Certificate Worker admin authorization is not configured.');
    if (!response.ok) throw new Error(payload.error || `Quotes service returned ${response.status}.`);
    return payload;
  }

  const post = (path, body) => apiRequest(path, { method: 'POST', body: JSON.stringify(body) });
  const money = value => `£${Number(value).toFixed(2)}`;

  function ukDate(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    return `${String(date.getUTCDate()).padStart(2, '0')}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${date.getUTCFullYear()}`;
  }

  function expiryText(quote) {
    if (quote.status !== 'open') return `Expires ${ukDate(quote.expires_at)}`;
    const days = Math.max(0, Math.ceil((new Date(quote.expires_at).getTime() - Date.now()) / 86400000));
    return `Expires ${ukDate(quote.expires_at)} (expires in ${days} day${days === 1 ? '' : 's'})`;
  }

  function parsePrice(value) {
    const numeric = Number(String(value || '').replace(/,/g, '').replace(/[^\d.-]/g, ''));
    return Number.isFinite(numeric) ? numeric : 0;
  }

  function editionLabel(artwork) {
    const base = EDITION[artwork.editionType] || '';
    return artwork.editionType === 'limited' && artwork.editionSize ? `${base} of ${artwork.editionSize}` : base;
  }

  function createField(labelText, control, hintText = '') {
    const field = element('div', undefined, 'field');
    const label = element('label', labelText);
    if (control.id) label.htmlFor = control.id;
    field.append(label, control);
    if (hintText) field.append(element('span', hintText, 'hint'));
    return field;
  }

  function input(id, type = 'text', value = '') {
    const control = element('input');
    if (id) control.id = id;
    control.type = type;
    control.value = value;
    return control;
  }

  function chip(statusName) {
    const colours = { open: '#1d6b3a', paid: '#2f4858', expired: '#8a5a00', cancelled: '#8a1f1f' };
    const node = element('span', statusName);
    node.style.cssText = `display:inline-block;padding:2px 10px;border-radius:999px;color:#fff;font-size:12px;text-transform:uppercase;letter-spacing:.04em;background:${colours[statusName] || '#555'}`;
    return node;
  }

  async function openDocument(quoteNumber) {
    const html = await apiRequest(`/api/admin/quotes/document?quoteNumber=${encodeURIComponent(quoteNumber)}`, {}, 'text');
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
    if (!window.open(url, '_blank')) throw new Error('The browser blocked the quote window. Allow pop-ups for this site and try again.');
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  async function loadList() {
    const result = await apiRequest('/api/admin/quotes?page=1&per_page=50');
    listBox.replaceChildren();
    if (!result.quotes?.length) {
      listBox.append(element('p', 'No quotes yet.', 'hint'));
      return;
    }
    for (const quote of result.quotes) {
      const row = element('button', undefined, 'btn');
      row.type = 'button';
      row.style.cssText = 'display:flex;gap:10px;align-items:center;flex-wrap:wrap;width:100%;text-align:left;margin-bottom:6px';
      row.append(
        element('strong', quote.quote_number),
        chip(quote.status),
        element('span', quote.customer_name),
        element('span', quote.item_count > 1 ? `${quote.item_count} artworks` : (quote.item_title || ''), 'hint'),
        element('span', money(quote.total)),
        element('span', expiryText(quote), 'hint')
      );
      row.addEventListener('click', () => showDetail(quote.quote_number).catch(error => setStatus(error.message, 'error')));
      listBox.append(row);
    }
  }

  async function showDetail(quoteNumber, message) {
    const { quote, items } = await apiRequest(`/api/admin/quotes/detail?quoteNumber=${encodeURIComponent(quoteNumber)}`);
    renderDetail(quote, items);
    if (message) setStatus(message.text, message.kind);
  }

  function action(label, className, handler) {
    const button = element('button', label, className);
    button.type = 'button';
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        await handler();
      } catch (error) {
        setStatus(error.message, 'error');
      } finally {
        button.disabled = false;
      }
    });
    return button;
  }

  function renderDetail(quote, items) {
    detailBox.replaceChildren();
    detailBox.hidden = false;
    const itemLines = items.map(item => `${item.artwork_code ? `${item.artwork_code} · ` : ''}${item.title} · ${item.edition_label} · ${item.quantity > 1 ? `${item.quantity} × ` : ''}${money(item.unit_price)}`);
    const head = element('h3', quote.quote_number);
    head.append(' ', chip(quote.status));
    const lines = [
      `${quote.customer_name} <${quote.customer_email}>`,
      ...itemLines,
      `Delivery ${money(quote.delivery_cost)} · Total ${money(quote.total)}`,
      `Created ${ukDate(quote.created_at)} · ${expiryText(quote)}`,
      quote.paid_at ? `Paid ${ukDate(quote.paid_at)}${quote.invoice_number ? ` · Invoice ${quote.invoice_number}` : ''}` : '',
      quote.notes ? `Notes: ${quote.notes}` : '',
      quote.made_to_order ? 'Made to the customer\'s specification (no right to cancel).' : (quote.max_return_cost ? `Estimated maximum return cost: ${money(quote.max_return_cost)}` : ''),
      quote.emailed_at ? `Emailed ${ukDate(quote.emailed_at)}` : 'Not emailed yet'
    ].filter(Boolean);
    detailBox.append(head, ...lines.map(line => element('p', line, 'hint')));

    const linkRow = element('p', undefined, 'hint');
    linkRow.textContent = quote.payment_link_url
      ? `Payment link: ${quote.payment_link_url}`
      : 'No payment link yet. Retry Mollie, or paste a link below.';
    detailBox.append(linkRow);

    const buttons = element('div');
    buttons.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;margin:8px 0';
    buttons.append(action('Open quote document', 'btn', () => openDocument(quote.quote_number)));
    if (quote.status !== 'cancelled') {
      buttons.append(action(quote.emailed_at ? 'Send by email again' : 'Send by email', 'btn', async () => {
        if (!window.confirm(`Email ${quote.quote_number} to ${quote.customer_email}?`)) return;
        try {
          const result = await post('/api/admin/quotes/email', { quoteNumber: quote.quote_number });
          await refresh(quote.quote_number, { text: `Quote emailed to ${quote.customer_email} on ${ukDate(result.emailedAt)}.`, kind: 'success' });
        } catch (error) {
          setStatus(error.message, 'error');
        }
      }));
      const subject = `Quote ${quote.quote_number}`;
      const body = [
        `Dear ${quote.customer_name},`, '',
        `Here is your quote ${quote.quote_number}, valid until ${ukDate(quote.expires_at)}. Total: ${money(quote.total)}.`,
        quote.payment_link_url ? `Pay securely online: ${quote.payment_link_url}` : '', '',
        'Kind regards,', 'Jose Rodrigues'
      ].filter((line, index, all) => line || all[index - 1] !== '').join('\n');
      const mail = element('a', 'Open in my mail app', 'btn');
      mail.href = `mailto:${encodeURIComponent(quote.customer_email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
      buttons.append(mail);
    }
    if (quote.payment_link_url) {
      buttons.append(action('Copy payment link', 'btn', async () => {
        await navigator.clipboard.writeText(quote.payment_link_url);
        setStatus('Payment link copied.', 'success');
      }));
      buttons.append(action('Show QR', 'btn', async () => {
        const svg = await apiRequest(`/api/admin/quotes/qr?quoteNumber=${encodeURIComponent(quote.quote_number)}`, {}, 'text');
        const holder = detailBox.querySelector('[data-qr]') || element('div');
        holder.dataset.qr = '1';
        holder.style.cssText = 'width:220px;background:#fff;padding:8px;margin:8px 0';
        holder.replaceChildren();
        const image = element('img');
        image.alt = `QR code for ${quote.quote_number}`;
        image.style.width = '100%';
        image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
        holder.append(image);
        detailBox.append(holder);
      }));
    }
    if (quote.status === 'open') {
      buttons.append(action('Mark as paid', 'btn primary', () => markPaid(quote, items)));
      buttons.append(action('Cancel quote', 'btn danger', async () => {
        if (!window.confirm(`Cancel quote ${quote.quote_number}? The number is never reused.`)) return;
        await post('/api/admin/quotes/cancel', { quoteNumber: quote.quote_number });
        await refresh(quote.quote_number, { text: 'Quote cancelled.', kind: 'success' });
      }));
    }
    if (quote.status === 'expired' || quote.status === 'cancelled') {
      buttons.append(action('Reopen (7 days)', 'btn', async () => {
        if (!window.confirm(`Reopen ${quote.quote_number} for 7 days from now? It keeps the same number.`)) return;
        const result = await post('/api/admin/quotes/reopen', { quoteNumber: quote.quote_number });
        await refresh(quote.quote_number, {
          text: result.paymentLink?.message || 'Quote reopened.',
          kind: result.paymentLink?.ok === false ? 'error' : 'success'
        });
      }));
    }
    detailBox.append(buttons);

    if (quote.status === 'open') {
      const pasted = input('quote-paste-link', 'url');
      pasted.placeholder = 'https://…';
      const row = element('div');
      row.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;align-items:end';
      row.append(
        createField('Payment link', pasted, 'Paste a link by hand, or leave empty and retry Mollie.'),
        action(pasted.value ? 'Save link' : 'Save link / retry Mollie', 'btn', async () => {
          const result = await post('/api/admin/quotes/payment-link', {
            quoteNumber: quote.quote_number,
            ...(pasted.value.trim() ? { url: pasted.value.trim() } : {})
          });
          await refresh(quote.quote_number, {
            text: result.paymentLink?.message || 'Payment link saved.',
            kind: result.paymentLink?.ok === false ? 'error' : 'success'
          });
        })
      );
      detailBox.append(row);
    }
  }

  async function markPaid(quote, items) {
    const count = items?.length || 1;
    if (!window.confirm(`Mark ${quote.quote_number} as paid? This records ${count > 1 ? `${count} sales` : 'the sale'} and creates one invoice.`)) return;
    setStatus('Recording sale and invoice…');
    const result = await post('/api/admin/quotes/paid', { quoteNumber: quote.quote_number });
    const failures = [];
    for (const update of result.availability || []) {
      const artwork = artworks.find(entry => entry.slug === update.slug);
      const item = (items || []).find(entry => entry.artwork_slug === update.slug);
      if (!artwork || item?.edition_type === 'open'
        || Boolean(artwork.available) === Boolean(update.artworkAvailable)) continue;
      try {
        await window.VlementAdmin.updateArtworkAvailability(
          artwork.slug,
          Boolean(update.artworkAvailable),
          `Update availability after quote ${quote.quote_number} was paid`
        );
        artwork.available = Boolean(update.artworkAvailable);
      } catch (error) {
        failures.push(`${artwork.title}: ${error.message}`);
      }
    }
    if (failures.length) {
      await refresh(quote.quote_number);
      throw new Error(`Quote paid and invoice ${result.sale?.invoice_number} saved, but artwork availability could not be updated (${failures.join('; ')}). Update it in the artwork editor.`);
    }
    await refresh(quote.quote_number, {
      text: `Paid. ${(result.sales?.length || 1) > 1 ? `${result.sales.length} sales` : `Sale ${result.sale?.sale_number}`} and invoice ${result.sale?.invoice_number || result.quote?.invoice_number} created.${result.alreadyPaid ? ' (Already paid earlier; nothing new was created.)' : ''}`,
      kind: 'success'
    });
    if (window.VlementSales && result.sale?.sale_number && !result.alreadyPaid) {
      setStatus(`${status.textContent} Open the invoice from Sales > Recent sales to print or email it.`, 'success');
    }
  }

  async function refresh(quoteNumber, message) {
    await loadList();
    await showDetail(quoteNumber, message);
  }

  function renderForm() {
    formBox.replaceChildren();
    const form = element('form');
    const pickers = element('div');
    const makePicker = () => {
      const select = element('select');
      select.className = 'quote-artwork';
      for (const artwork of artworks.filter(entry => entry.available)) {
        const code = codes.get(artwork.slug);
        const option = element('option', `${code ? `${code} · ` : ''}${artwork.title} · ${editionLabel(artwork) || 'Artwork'}`);
        option.value = artwork.slug;
        select.append(option);
      }
      return select;
    };
    const selectedSlugs = () => [...pickers.querySelectorAll('select')].map(entry => entry.value).filter(Boolean);
    const selectedItems = () => [...pickers.children].map(row => {
      const slug = row.querySelector('select').value;
      const artwork = artworks.find(entry => entry.slug === slug);
      const quantity = artwork?.editionType === 'open' ? Math.max(1, Math.min(20, Math.floor(Number(row.querySelector('input').value) || 1))) : 1;
      return { artworkSlug: slug, quantity };
    }).filter(entry => entry.artworkSlug);
    const addRow = element('button', 'Add another artwork', 'btn');
    addRow.type = 'button';
    const name = input('quote-customer-name');
    name.name = 'customerName';
    name.required = true;
    name.maxLength = 200;
    name.autocomplete = 'name';
    const email = input('quote-email', 'email');
    email.required = true;
    email.maxLength = 254;
    const line1 = input('quote-line1');
    const line2 = input('quote-line2');
    const city = input('quote-city');
    const postcode = input('quote-postcode');
    const country = input('quote-country', 'text', 'United Kingdom');
    const method = element('select');
    method.id = 'quote-delivery-method';
    for (const [value, entry] of Object.entries(DELIVERY)) {
      const option = element('option', entry.label);
      option.value = value;
      method.append(option);
    }
    const cost = input('quote-delivery-cost', 'number', '6.75');
    cost.min = '0';
    cost.step = '0.01';
    const notes = element('textarea');
    notes.id = 'quote-notes';
    notes.maxLength = 1000;
    const returnCost = input('quote-return-cost', 'number');
    returnCost.min = '0';
    returnCost.step = '0.01';
    const madeToOrder = input('quote-made-to-order', 'checkbox');
    madeToOrder.style.cssText = 'width:auto;margin-right:8px';
    const madeToOrderField = createField('Made to the customer\'s specification (no right to cancel)', madeToOrder);
    madeToOrderField.querySelector('label').style.cssText = 'display:inline;order:2';
    madeToOrderField.style.cssText = 'display:flex;align-items:center;flex-direction:row-reverse;justify-content:flex-end';
    const total = element('p', undefined, 'hint');

    const update = () => {
      const price = selectedItems().reduce((sum, item) => {
        const artwork = artworks.find(entry => entry.slug === item.artworkSlug);
        return sum + (artwork ? parsePrice(artwork.price) * item.quantity : 0);
      }, 0);
      const delivery = Math.max(0, Number(cost.value) || 0);
      total.textContent = `Artwork ${money(price)} + delivery ${money(delivery)} = total ${money(price + delivery)}`;
    };
    const addPicker = () => {
      const row = element('div');
      row.style.cssText = 'display:flex;gap:8px;align-items:center;margin-bottom:6px;flex-wrap:wrap';
      const select = makePicker();
      const quantity = input(undefined, 'number', '1');
      select.setAttribute('aria-label', 'Artwork');
      quantity.setAttribute('aria-label', 'Quantity');
      quantity.min = '1';
      quantity.max = '20';
      quantity.step = '1';
      quantity.title = 'Quantity (open editions only)';
      quantity.style.width = '70px';
      const syncQuantity = () => {
        const artwork = artworks.find(entry => entry.slug === select.value);
        quantity.hidden = artwork?.editionType !== 'open';
        if (quantity.hidden) quantity.value = '1';
        update();
      };
      select.addEventListener('change', syncQuantity);
      quantity.addEventListener('input', update);
      row.append(select, quantity);
      if (pickers.children.length) {
        const remove = element('button', 'Remove', 'btn');
        remove.type = 'button';
        remove.addEventListener('click', () => { row.remove(); update(); });
        row.append(remove);
      }
      pickers.append(row);
      syncQuantity();
    };
    method.addEventListener('change', () => {
      cost.value = DELIVERY[method.value].cost.toFixed(2);
      update();
    });
    addRow.addEventListener('click', addPicker);
    cost.addEventListener('input', update);
    addPicker();

    const submit = element('button', 'Create quote', 'btn primary');
    submit.type = 'submit';
    const artworkField = createField('Artworks', pickers, 'Price comes from the artwork data. Artworks are not reserved. Each artwork can appear once; all items share one quote and one invoice.');
    artworkField.append(addRow);
    form.append(
      artworkField,
      createField('Customer name', name),
      createField('Customer email', email),
      createField('Address line 1', line1),
      createField('Address line 2', line2),
      createField('Town or city', city),
      createField('Postcode', postcode),
      createField('Country', country),
      createField('Delivery method', method),
      createField('Delivery cost (GBP)', cost, 'Type the cost manually for originals and international orders.'),
      createField('Notes', notes),
      createField('Estimated maximum return cost (£)', returnCost, 'Optional. For large items that cannot go by normal post. Leave empty to omit the line.'),
      madeToOrderField,
      total,
      submit
    );
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const chosen = selectedItems();
      const slugs = chosen.map(entry => entry.artworkSlug);
      if (!slugs.length) {
        setStatus('No artworks are currently available to quote.', 'error');
        return;
      }
      if (new Set(slugs).size !== slugs.length) {
        setStatus('Each artwork can only appear once on a quote.', 'error');
        return;
      }
      submit.disabled = true;
      try {
        setStatus('Creating quote…');
        const result = await post('/api/admin/quotes', {
          customerName: name.value.trim(),
          customerEmail: email.value.trim(),
          address: {
            line1: line1.value.trim(),
            line2: line2.value.trim(),
            city: city.value.trim(),
            postcode: postcode.value.trim(),
            country: country.value.trim()
          },
          deliveryMethod: method.value,
          deliveryCost: Math.max(0, Number(cost.value) || 0),
          notes: notes.value.trim(),
          maxReturnCost: returnCost.value.trim() === '' ? null : Number(returnCost.value),
          madeToOrder: madeToOrder.checked,
          items: chosen
        });
        formBox.hidden = true;
        await refresh(result.quote.quote_number, {
          text: `Quote ${result.quote.quote_number} saved. ${result.paymentLink?.message || ''}`.trim(),
          kind: result.paymentLink?.ok === false ? 'error' : 'success'
        });
      } catch (error) {
        setStatus(error.message, 'error');
      } finally {
        submit.disabled = false;
      }
    });
    formBox.append(form);
  }

  async function openQuotes() {
    const modal = document.getElementById('modal');
    modal.replaceChildren();
    const heading = element('h2', 'Quotes');
    const hint = element('p', 'Enquiry → quote (valid 7 days) → customer pays via Mollie → Mark as paid creates the sale and invoice.', 'hint');
    status = element('div', '', 'status-banner info');
    status.setAttribute('role', 'status');
    status.hidden = true;
    const newButton = element('button', 'New quote', 'btn primary');
    newButton.type = 'button';
    newButton.addEventListener('click', () => {
      detailBox.hidden = true;
      formBox.hidden = false;
      renderForm();
    });
    formBox = element('section');
    formBox.hidden = true;
    detailBox = element('section');
    detailBox.hidden = true;
    listBox = element('div');
    const footer = element('div', undefined, 'modal-footer');
    const close = element('button', 'Close', 'btn');
    close.type = 'button';
    close.addEventListener('click', () => { document.getElementById('modal-overlay').hidden = true; });
    footer.append(close);
    modal.append(heading, hint, newButton, status, formBox, detailBox, listBox, footer);
    document.getElementById('modal-overlay').hidden = false;
    setStatus('Loading quotes and artworks…');
    try {
      const [artworkResult, codeResult] = await Promise.all([
        apiRequest('/api/admin/sales/artworks'),
        apiRequest('/api/admin/artwork-codes').catch(() => ({ codes: [] })),
        loadList()
      ]);
      artworks = artworkResult.artworks || [];
      codes = new Map((codeResult.codes || []).map(entry => [entry.artwork_slug, entry.artwork_code]));
      setStatus('');
    } catch (error) {
      setStatus(error.message, 'error');
    }
  }

  window.VlementQuotes = { open: openQuotes };
})();
