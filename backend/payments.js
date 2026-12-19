// REVORA payments: fiat (Paystack, Flutterwave) and crypto (NOWPayments).
// Keys live ONLY in Project secrets and are attached by tao1.fetch; this file never sees or logs them
// (the one exception is the NOWPayments IPN secret, used server-side only to check a webhook signature).
//   GET  /api/pay/methods           -> which providers are connected (true/false only)
//   POST /api/pay/start             -> { listingId, method, name, email, phone } : saves the order, returns the provider's checkout link
//   GET  /api/pay/status?ref=REF    -> checks the payment with the provider and returns the order summary
//   POST /api/pay/ipn/nowpayments   -> crypto confirmation webhook (signed)
// The price always comes from the listing in the database, never from the page.
import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';

export const PROVIDERS = {
  paystack: { label: 'Paystack', secret: 'PAYSTACK_SECRET_KEY', kind: 'fiat' },
  flutterwave: { label: 'Flutterwave', secret: 'FLUTTERWAVE_SECRET_KEY', kind: 'fiat' },
  crypto: { label: 'Crypto (NOWPayments)', secret: 'NOWPAYMENTS_API_KEY', kind: 'crypto' }
};
const has = (name) => Boolean(globalThis.tao1?.secrets?.[name]);
const clip = (s, n) => String(s ?? '').trim().slice(0, n);
const now = () => new Date().toISOString();
const newRef = () => 'RV' + randomBytes(6).toString('hex').toUpperCase();

function origin (req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || (req.socket?.encrypted ? 'https' : 'http');
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return `${proto}://${host}`;
}
function providerError (label, r) {
  const st = r?.status || 0;
  const msg = r?.json?.message || r?.json?.error?.message || (typeof r?.json?.error === 'string' ? r.json.error : '') || '';
  if (st === 401 || st === 403) return `${label} refused the key (${st}). Check it in Project settings → Secrets.`;
  if (st === 429) return `${label} is busy (429). Please try again in a minute.`;
  if (st === 504 || st === 0) return `${label} did not answer in time. Please try again.`;
  return `${label} could not start the payment (${st})${msg ? ': ' + clip(msg, 160) : ''}.`;
}

async function initPayment (method, { ref, amount, title, email, name, phone, back }) {
  const f = globalThis.tao1.fetch;
  if (method === 'paystack') {
    const r = await f('https://api.paystack.co/transaction/initialize', { secret: 'PAYSTACK_SECRET_KEY', method: 'POST', body: { email, amount: Math.round(amount * 100), currency: 'NGN', reference: ref, callback_url: back, metadata: { reference: ref, item: title, buyer_name: name, buyer_phone: phone } } });
    const url = r?.json?.data?.authorization_url;
    return url ? { url, providerRef: ref } : { error: providerError('Paystack', r) };
  }
  if (method === 'flutterwave') {
    const r = await f('https://api.flutterwave.com/v3/payments', { secret: 'FLUTTERWAVE_SECRET_KEY', method: 'POST', body: { tx_ref: ref, amount, currency: 'NGN', redirect_url: back, customer: { email, name, phonenumber: phone }, customizations: { title: 'REVORA', description: clip(title, 90) } } });
    const url = r?.json?.data?.link;
    return url ? { url, providerRef: ref } : { error: providerError('Flutterwave', r) };
  }
  if (method === 'crypto') {
    const r = await f('https://api.nowpayments.io/v1/invoice', { secret: 'NOWPAYMENTS_API_KEY', method: 'POST', body: { price_amount: amount, price_currency: 'ngn', order_id: ref, order_description: clip(title, 90), success_url: back, cancel_url: back } });
    const url = r?.json?.invoice_url;
    return url ? { url, providerRef: String(r.json.id || '') } : { error: providerError('NOWPayments', r) };
  }
  return { error: 'Choose a payment method' };
}

// -> 'paid' | 'pending' | 'failed' | 'unknown'
async function checkPayment (order, extra) {
  const f = globalThis.tao1.fetch; const method = order.paymentmethod; const ref = order.reference;
  if (!PROVIDERS[method] || !has(PROVIDERS[method].secret)) return 'unknown';
  if (method === 'paystack') {
    const r = await f(`https://api.paystack.co/transaction/verify/${encodeURIComponent(ref)}`, { secret: 'PAYSTACK_SECRET_KEY' });
    const d = r?.json?.data; if (!d) return 'unknown';
    if (d.status === 'success' && Number(d.amount) >= Number(order.amount) * 100 && String(d.currency).toUpperCase() === 'NGN') return 'paid';
    return ['failed', 'abandoned', 'reversed'].includes(d.status) ? 'failed' : 'pending';
  }
  if (method === 'flutterwave') {
    const r = await f(`https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(ref)}`, { secret: 'FLUTTERWAVE_SECRET_KEY' });
    const d = r?.json?.data; if (!d) return 'unknown';
    if (d.status === 'successful' && Number(d.amount) >= Number(order.amount) && String(d.currency).toUpperCase() === 'NGN') return 'paid';
    return d.status === 'failed' ? 'failed' : 'pending';
  }
  if (method === 'crypto') {
    const pid = clip(extra?.npId, 30).replace(/\D/g, '');
    if (!pid) return 'pending';
    const r = await f(`https://api.nowpayments.io/v1/payment/${pid}`, { secret: 'NOWPAYMENTS_API_KEY' });
    const d = r?.json; if (!d || String(d.order_id) !== ref) return 'unknown';
    if (['finished', 'confirmed', 'sending'].includes(d.payment_status)) return 'paid';
    return ['failed', 'expired', 'refunded'].includes(d.payment_status) ? 'failed' : 'pending';
  }
  return 'unknown';
}

async function markPaid (store, order) {
  await store.run("UPDATE orders SET paymentstatus = 'paid_held', status = 'awaiting_handover', paidat = ?, updated_at = ? WHERE id = ? AND paymentstatus <> 'paid_held'", [now(), now(), order.id]);
  // The item is taken: it leaves the public catalogue so nobody else pays for it.
  await store.run("UPDATE listings SET status = 'sold', updated_at = ? WHERE id = ?", [now(), Number(order.listingid)]);
}
const summary = (o) => ({ reference: o.reference, title: o.title, amount: Number(o.amount) || 0, method: o.paymentmethod, methodLabel: PROVIDERS[o.paymentmethod]?.label || o.paymentmethod, status: o.status, paymentStatus: o.paymentstatus, createdAt: o.created_at, paidAt: o.paidat || null });

export async function payments ({ store, json, fail, readBody, req, res, url, me }) {
  const p = url.pathname;

  if (p === '/api/pay/methods' && req.method === 'GET') {
    const out = {}; for (const [k, v] of Object.entries(PROVIDERS)) out[k] = { label: v.label, kind: v.kind, connected: has(v.secret), secret: v.secret };
    return json(res, 200, { methods: out });
  }

  if (p === '/api/pay/start' && req.method === 'POST') {
    const b = await readBody(req).catch(() => ({}));
    const method = String(b.method || '');
    const name = clip(b.name, 80); const email = clip(b.email, 120).toLowerCase(); const phone = clip(b.phone, 30);
    const errors = {};
    if (!PROVIDERS[method]) errors.method = 'Choose how you want to pay';
    if (name.length < 2) errors.name = 'Enter your name';
    if (!/^\S+@\S+\.\S+$/.test(email)) errors.email = 'Enter a valid email for your receipt';
    if (phone.replace(/\D/g, '').length < 7) errors.phone = 'Enter a phone number the seller can reach';
    if (Object.keys(errors).length) return fail(res, 400, 'validation', 'Check the highlighted fields', errors);
    const id = Number(String(b.listingId || '').replace(/\D/g, '') || 0);
    const item = /^\d+$/.test(String(b.listingId || '')) ? await store.get('SELECT * FROM listings WHERE id = ?', [id]) : null;
    if (!item) return fail(res, 404, 'not_found', 'Sample devices are for illustration and cannot be bought. Choose a live listing.');
    if (item.status !== 'published') return fail(res, 409, 'unavailable', 'This item is no longer available.');
    if (me && Number(item.owner_id) === Number(me.id)) return fail(res, 403, 'own_listing', 'You cannot buy your own listing.');

    const prov = PROVIDERS[method]; const ref = newRef(); const amount = Number(item.price) || 0;
    const t = now();
    const ins = await store.run('INSERT INTO orders (created_at, updated_at, owner_id, listingid, title, image, amount, seller, sellerid, status, paymentstatus, commissionrate, paymentmethod, reference, buyername, buyeremail, buyerphone) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [t, t, me ? me.id : null, String(item.id), item.title, String(item.image || '').startsWith('data:') ? `/api/market/cover/${item.id}` : (item.image || ''), amount, item.seller || 'REVORA seller', item.owner_id == null ? 'revora' : `u${item.owner_id}`, 'awaiting_payment', 'unpaid', 0.07, method, ref, name, email, phone]);
    const order = { reference: ref, title: item.title, amount, method, methodLabel: prov.label, status: 'awaiting_payment', paymentStatus: 'unpaid', createdAt: t, id: ins.lastId };

    if (!has(prov.secret)) {
      // Saved, but the owner has not connected this provider yet: say so plainly, no pretend payment.
      return json(res, 201, { order, needs: prov.secret, message: `Your order ${ref} is saved, but ${prov.label} payments are not connected on REVORA yet, so no money was taken.` });
    }
    const back = `${origin(req)}/#/pay?ref=${ref}`;
    const r = await initPayment(method, { ref, amount, title: item.title, email, name, phone, back });
    if (r.error) {
      await store.run("UPDATE orders SET paymentstatus = 'start_failed', updated_at = ? WHERE reference = ?", [now(), ref]);
      return json(res, 201, { order: { ...order, paymentStatus: 'start_failed' }, error: { code: 'provider', message: r.error } });
    }
    if (r.providerRef) await store.run('UPDATE orders SET providerref = ? WHERE reference = ?', [r.providerRef, ref]);
    return json(res, 201, { order, url: r.url });
  }

  if (p === '/api/pay/status' && req.method === 'GET') {
    const ref = clip(url.searchParams.get('ref'), 20).toUpperCase();
    const o = /^RV[0-9A-F]{12}$/.test(ref) ? await store.get('SELECT * FROM orders WHERE reference = ?', [ref]) : null;
    if (!o) return fail(res, 404, 'not_found', 'We could not find that payment reference.');
    if (o.paymentstatus !== 'paid_held') {
      const state = await checkPayment(o, { npId: url.searchParams.get('NP_id') || url.searchParams.get('np_id') }).catch(() => 'unknown');
      if (state === 'paid') await markPaid(store, o);
      else if (state === 'failed') await store.run("UPDATE orders SET paymentstatus = 'failed', updated_at = ? WHERE id = ?", [now(), o.id]);
    }
    const fresh = await store.get('SELECT * FROM orders WHERE id = ?', [o.id]);
    return json(res, 200, { order: summary(fresh), connected: has(PROVIDERS[fresh.paymentmethod]?.secret || '') });
  }

  if (p === '/api/pay/ipn/nowpayments' && req.method === 'POST') {
    const secret = globalThis.tao1?.secrets?.NOWPAYMENTS_IPN_SECRET;
    if (!secret) return fail(res, 503, 'needs_key', 'NOWPAYMENTS_IPN_SECRET is not set');
    const b = await readBody(req).catch(() => ({}));
    const sortDeep = (v) => Array.isArray(v) ? v.map(sortDeep) : v && typeof v === 'object' ? Object.keys(v).sort().reduce((o, k) => (o[k] = sortDeep(v[k]), o), {}) : v;
    const want = createHmac('sha512', secret).update(JSON.stringify(sortDeep(b))).digest('hex');
    const got = String(req.headers['x-nowpayments-sig'] || '');
    if (got.length !== want.length || !timingSafeEqual(Buffer.from(got), Buffer.from(want))) return fail(res, 401, 'bad_signature', 'Signature does not match');
    const o = await store.get("SELECT * FROM orders WHERE reference = ? AND paymentmethod = 'crypto'", [clip(b.order_id, 20)]);
    if (o && ['finished', 'confirmed', 'sending'].includes(b.payment_status)) await markPaid(store, o);
    return json(res, 200, { ok: true });
  }
  return fail(res, 404, 'not_found', 'No such payment route');
}
