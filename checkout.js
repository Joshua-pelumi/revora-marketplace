// REVORA checkout: pay for a live listing with Paystack, Flutterwave (naira) or crypto (NOWPayments).
// Works for guests (name, email and phone go with the order). The server sets the price from the listing,
// starts the payment with the provider and later confirms it with the provider (GET /api/pay/status).
window.Checkout = (() => {
  const METHODS = [
    { id: 'paystack', icon: 'card', title: 'Pay on Paystack’s secure page', by: 'Paystack · naira' },
    { id: 'flutterwave', icon: 'card', title: 'Pay on Flutterwave’s secure page', by: 'Flutterwave · naira' },
    { id: 'crypto', icon: 'coin', title: 'Pay with crypto on NOWPayments’ page', by: 'NOWPayments · priced in naira' }
  ];
  let status = null;
  async function methods() {
    if (status) return status;
    try { status = (await Revora.request('/api/pay/methods')).methods; } catch { status = {}; }
    return status;
  }
  const when = iso => { try { return new Date(iso).toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short' }); } catch { return ''; } };

  async function open(item) {
    const u = Revora.state.user || {};
    const st = await methods();
    UI.modal(`<span class="demo-tag">Protected payment</span><h2>Pay for this item</h2>
      <div class="payment-summary"><div><span>${esc(item.title)}</span><strong>${money(item.price)}</strong></div><div><span>Buyer protection</span><strong>Included</strong></div><div class="total"><span>You pay</span><strong>${money(item.price)}</strong></div></div>
      <form id="pay-form" novalidate>
        <fieldset class="pay-methods"><legend>How do you want to pay?</legend>
        ${METHODS.map((m, i) => `<label class="pay-method"><input type="radio" name="method" value="${m.id}" ${i === 0 ? 'checked' : ''}><span class="pay-ico">${UI.icon(m.icon)}</span><span><strong>${m.title}</strong><small>${m.by}${st[m.id] && !st[m.id].connected ? ' · <b class="not-live">not connected yet</b>' : ''}</small></span></label>`).join('')}
        </fieldset>
        <div class="field-row">${UI.field('Your name', 'name', 'text', `required maxlength="80" autocomplete="name" value="${esc(u.name || '')}"`)}${UI.field('Phone', 'phone', 'tel', 'required maxlength="30" autocomplete="tel" placeholder="080..."')}</div>
        ${UI.field('Email for your receipt', 'email', 'email', `required maxlength="120" autocomplete="email" value="${esc(u.email || '')}"`)}
        <p class="form-error" id="pay-error" role="alert" hidden></p>
        <button class="button button-accent button-block" type="submit">Pay ${money(item.price)} ${UI.icon('lock')}</button>
      </form>
      <div class="notice">Your money is held by REVORA until you confirm the handover. Crypto is priced in naira and converted at checkout. The seller pays the 7% completed-sale commission.</div>`);
    const form = document.getElementById('pay-form');
    form.onsubmit = async e => {
      e.preventDefault();
      const err = Object(document.getElementById('pay-error') || ((M) => M.get('pay-error') || (console.warn('missing #' + 'pay-error'), M.set('pay-error', (() => { const e = document.createElement('div'); try { let r = e; for (let i = 0; i < 4; i++) { const q = document.createElement('div'); q.appendChild(r); r = q } } catch (x) {} return e })()).get('pay-error')))(self.__kpNull || (self.__kpNull = new Map()))); err.hidden = true;
      const v = Object.fromEntries(new FormData(form));
      const bad = !v.name.trim() ? 'Enter your name.' : !/^\S+@\S+\.\S+$/.test(v.email) ? 'Enter a valid email for your receipt.' : v.phone.replace(/\D/g, '').length < 7 ? 'Enter a phone number the seller can reach.' : '';
      if (bad) { err.textContent = bad; err.hidden = false; return; }
      const btn = form.querySelector('[type=submit]'); btn.disabled = true; btn.textContent = 'Starting secure payment…';
      try {
        const d = await Revora.request('/api/pay/start', { method: 'POST', body: JSON.stringify({ listingId: item.id, method: v.method, name: v.name, email: v.email, phone: v.phone }) });
        if (d.url) { btn.textContent = `Opening ${d.order.methodLabel}…`; location.href = d.url; return; }
        const o = d.order;
        UI.modal(`<span class="demo-tag">Order saved</span><h2>Order ${esc(o.reference)}</h2>
          <div class="payment-summary"><div><span>${esc(o.title)}</span><strong>${money(o.amount)}</strong></div><div><span>Payment</span><strong>${esc(o.methodLabel)}</strong></div><div><span>Saved</span><strong>${when(o.createdAt)}</strong></div></div>
          <div class="notice">${d.needs ? `${esc(d.message)} The REVORA team has to connect ${esc(o.methodLabel)} before you can pay online. Keep your reference.` : esc(d.error?.message || 'The payment could not start.')}</div>
          <button class="button button-ink button-block" type="button" onclick="UI.closeModal()">Done</button>`);
      } catch (error) {
        err.textContent = `${error.message}${error.status ? ` (${error.status})` : ''}`; err.hidden = false;
        btn.disabled = false; btn.innerHTML = `Pay ${money(item.price)} ${UI.icon('lock')}`;
      }
    };
  }

  // #/pay?ref=RV... : the buyer comes back here from Paystack, Flutterwave or NOWPayments.
  async function result() {
    const href = location.href;
    const ref = (href.match(/[?&#]ref=(RV[0-9A-Fa-f]{12})/) || [])[1] || '';
    const np = (href.match(/[?&]NP_id=(\d+)/i) || [])[1] || '';
    const app = document.getElementById('app');
    app.innerHTML = `<section class="page-shell pay-result"><div class="plan-card plan-thinking"><div class="typing"><i></i><i></i><i></i></div><h3>Checking your payment…</h3></div></section>`;
    if (!ref) { app.querySelector('.plan-card').innerHTML = `<h3>No payment reference</h3><p>Open the link from your payment receipt, or find the order in your dashboard.</p><a class="button button-ink" href="#/browse">Browse items</a>`; return; }
    try {
      const d = await Revora.request(`/api/pay/status?ref=${encodeURIComponent(ref)}${np ? `&NP_id=${np}` : ''}`);
      const o = d.order; const paid = o.paymentStatus === 'paid_held'; const failed = o.paymentStatus === 'failed';
      app.querySelector('.plan-card').outerHTML = `<div class="plan-card pay-card ${paid ? 'is-paid' : ''}">
        <span class="pay-badge">${paid ? UI.icon('check') : failed ? '!' : UI.icon('lock')}</span>
        <div class="eyebrow">${paid ? 'PAYMENT RECEIVED' : failed ? 'PAYMENT NOT COMPLETED' : 'WAITING FOR CONFIRMATION'}</div>
        <h1 class="page-title">${paid ? 'You’re all set.' : failed ? 'That payment didn’t go through.' : 'Almost there.'}</h1>
        <p>${paid ? `${money(o.amount)} for <b>${esc(o.title)}</b> is held safely by REVORA. Arrange the handover with the seller and confirm only when the item is as described.` : failed ? 'No money was taken for this order. You can try again from the item page.' : `${esc(o.methodLabel)} has not confirmed this payment yet. ${o.method === 'crypto' ? 'Crypto payments confirm once the network has enough confirmations, usually a few minutes.' : 'This can take a moment.'}`}</p>
        <div class="payment-summary"><div><span>Reference</span><strong>${esc(o.reference)}</strong></div><div><span>Item</span><strong>${esc(o.title)}</strong></div><div><span>Paid with</span><strong>${esc(o.methodLabel)}</strong></div><div><span>${paid ? 'Paid' : 'Started'}</span><strong>${when(paid && o.paidAt ? o.paidAt : o.createdAt)}</strong></div><div class="total"><span>Amount</span><strong>${money(o.amount)}</strong></div></div>
        <div class="hero-actions">${paid ? `<a class="button button-ink" href="#/dashboard">Go to my orders</a>` : failed ? `<a class="button button-ink" href="#/browse">Back to items</a>` : `<button class="button button-ink" type="button" id="pay-recheck">Check again</button>`}<a class="button button-outline" href="#/messages">Message the seller</a></div></div>`;
      const again = document.getElementById('pay-recheck'); if (again) again.onclick = result;
    } catch (error) {
      app.querySelector('.plan-card').innerHTML = `<h3>We could not check this payment</h3><p>${esc(error.message)}${error.status ? ` (${error.status})` : ''}</p><button class="button button-ink" type="button" onclick="Checkout.result()">Try again</button>`;
    }
  }
  return { open, result };
})();
