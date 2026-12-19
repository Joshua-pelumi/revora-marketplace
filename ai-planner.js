// REVORA AI planner: the #/planner page (real AI over real listings, via POST /api/ai/plan)
// and the animated phone demo on the home page (clearly labelled as a demo).
window.Planner = (() => {
  const app = () => document.getElementById('app');
  const IDEAS = [
    ['Home office workspace', 'A home office workspace for remote work: a reliable laptop for spreadsheets and video calls, plus a phone for WhatsApp business.'],
    ['Student setup', 'A student setup: a laptop for assignments and research, and an affordable phone.'],
    ['Small business kit', 'A small business kit: a phone with a good camera for product photos and a device for keeping records.'],
    ['Content creator', 'A content creator kit: a phone with a strong camera and a laptop that can edit videos.']
  ];

  function page() {
    const q = new URLSearchParams(location.hash.split('?')[1] || '');
    const budget = Number(q.get('budget')) || 500000;
    app().innerHTML = `<section class="page-shell planner-page" data-sec="planner">
      <div class="page-head"><div><div class="eyebrow">REVORA AI PLANNER</div><h1 class="page-title">Plan a setup on your budget.</h1><p class="page-lede">Tell REVORA AI how much you have and what it is for. It builds the best combination from items listed on REVORA right now, adds up the total, and shows what is left.</p></div></div>
      <div class="planner-layout">
        <form class="form-card planner-form" id="planner-form" novalidate>
          <h2>Your budget and goal</h2>
          <div class="field"><label for="plan-budget">Budget (₦)</label><input id="plan-budget" name="budget" type="number" inputmode="numeric" min="1000" step="1000" value="${budget}" required></div>
          <div class="field"><label for="plan-goal">What is it for?</label><textarea id="plan-goal" name="goal" required minlength="3" placeholder="e.g. Set up my workspace: laptop for design work and a phone for calls">${esc(q.get('goal') || 'Set up my workspace: a laptop for work and a phone for calls.')}</textarea></div>
          <div class="planner-ideas" aria-label="Ideas">${IDEAS.map(([l, g]) => `<button type="button" class="chip" data-goal="${esc(g)}">${esc(l)}</button>`).join('')}</div>
          <p class="form-error" id="plan-error" role="alert" hidden></p>
          <button class="button button-ink button-block" type="submit">${UI.icon('spark')} Plan my setup</button>
          <p class="planner-small">REVORA AI only suggests items that are listed on REVORA. Sample devices are marked and cannot be bought.</p>
        </form>
        <div class="planner-result" id="plan-result" aria-live="polite">${idle()}</div>
      </div></section>`;
    UI.hydrate(app());
    const form = document.getElementById('planner-form');
    form.querySelectorAll('[data-goal]').forEach(b => b.onclick = () => { form.goal.value = b.dataset.goal; form.goal.focus(); });
    form.onsubmit = async e => {
      e.preventDefault();
      const err = Object(document.getElementById('plan-error') || ((M) => M.get('plan-error') || (console.warn('missing #' + 'plan-error'), M.set('plan-error', (() => { const e = document.createElement('div'); try { let r = e; for (let i = 0; i < 4; i++) { const q = document.createElement('div'); q.appendChild(r); r = q } } catch (x) {} return e })()).get('plan-error')))(self.__kpNull || (self.__kpNull = new Map()))); err.hidden = true;
      const b = Number(form.budget.value), goal = form.goal.value.trim();
      if (!b || b < 1000) { err.textContent = 'Enter a budget of at least ₦1,000.'; err.hidden = false; form.budget.focus(); return; }
      if (goal.length < 3) { err.textContent = 'Tell REVORA AI what the setup is for.'; err.hidden = false; form.goal.focus(); return; }
      const btn = form.querySelector('[type=submit]'); btn.disabled = true;
      const out = document.getElementById('plan-result'); out.innerHTML = thinking(b);
      try {
        const data = await Revora.request('/api/ai/plan', { method: 'POST', body: JSON.stringify({ budget: b, goal }) });
        out.innerHTML = result(data); UI.hydrate(out);
      } catch (error) {
        out.innerHTML = `<div class="plan-card plan-error"><h3>We could not make a plan just now</h3><p>${esc(error.message)}${error.status ? ` (${error.status})` : ''}</p><button class="button button-ink" type="button" onclick="document.querySelector('#planner-form [type=submit]').click()">Try again</button></div>`;
      } finally { btn.disabled = false; }
    };
  }
  const idle = () => `<div class="plan-card plan-idle"><span class="plan-orb">${'✦'}</span><h3>Your plan appears here</h3><p>Try “Set up my workspace with ₦500,000”. You will get the items, why each one fits, the total and what is left.</p></div>`;
  const thinking = b => `<div class="plan-card plan-thinking"><div class="typing"><i></i><i></i><i></i></div><h3>Planning with ${money(b)}…</h3><ul><li>Reading today's listings</li><li>Matching items to your goal</li><li>Keeping the total inside your budget</li></ul></div>`;

  function result(d) {
    const picks = d.picks || [];
    const note = d.source === 'ai' ? '' : `<div class="notice">REVORA AI could not be reached just now${d.note ? ` (${esc(d.note)})` : ''}. This plan is a best-fit match worked out from the same listings.</div>`;
    if (!picks.length) return `<div class="plan-card">${note}<h3>Nothing listed fits ${money(d.budget)} yet</h3><p>${esc(d.summary)}</p><p>Post a request and sellers with a match can come to you.</p><a class="button button-ink" href="#/requests">Post a request ${UI.icon('arrow')}</a></div>`;
    return `<div class="plan-card plan-done">${note}
      <div class="plan-head"><span class="demo-tag">${d.source === 'ai' ? 'REVORA AI' : 'Best-fit match'}</span><h3>Your ${money(d.budget)} plan</h3><p>${esc(d.summary)}</p></div>
      <ol class="plan-picks">${picks.map(p => `<li class="plan-pick">
        ${p.image ? `<img src="${esc(p.image)}" alt="${esc(p.title)}" width="72" height="72" loading="lazy">` : `<span class="plan-ph">${UI.icon('phone')}</span>`}
        <div><strong>${esc(p.title)}</strong><small>${esc(p.category)} · ${esc(p.condition || '')}${p.sample ? ' · <b class="sample-flag">Sample · not for sale</b>' : ''}</small><p>${esc(p.why)}</p></div>
        <div class="plan-price"><b>${money(p.price)}</b>${p.sample ? '' : `<a class="text-link" href="#/device/${encodeURIComponent(p.id)}">View & buy ${UI.icon('arrow')}</a>`}</div></li>`).join('')}</ol>
      <dl class="plan-total"><div><dt>${money(d.total)}</dt><dd>Total</dd></div><div><dt>${money(d.left)}</dt><dd>Left of your budget</dd></div><div><dt>${picks.length}</dt><dd>${picks.length === 1 ? 'Item' : 'Items'}</dd></div></dl>
      ${(d.tips || []).length ? `<div class="plan-tips"><strong>Before you pay</strong><ul>${d.tips.map(t => `<li>${esc(t)}</li>`).join('')}</ul></div>` : ''}
      <p class="planner-small">Pay for each item with Paystack, Flutterwave or crypto. Your money is held until you confirm the handover.</p></div>`;
  }

  // ---- Home page phone demo (a scripted animation with sample items; labelled on the page) ----
  const SCRIPT = {
    ask: 'Set up my workspace with ₦500,000',
    reply: 'Here’s a ₦500,000 workspace from listings near you in Igbo-Ora:',
    items: [
      { img: 'images/thinkpad-x1.webp', t: 'ThinkPad X1 Carbon · 256GB', p: 365000, why: 'Fast for work and video calls' },
      { img: 'images/tecno-camon.webp', t: 'Tecno Camon 20 · 128GB', p: 98000, why: 'Great battery for WhatsApp business' }
    ]
  };
  let running = false;
  const wait = ms => new Promise(r => setTimeout(r, ms));
  async function demo() {
    const root = document.getElementById('ai-demo');
    if (!root || running) return;
    const chat = root.querySelector('.pd-chat'), input = root.querySelector('.pd-input span');
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const total = SCRIPT.items.reduce((s, i) => s + i.p, 0);
    const final = () => `<div class="pd-msg me">${esc(SCRIPT.ask)}</div><div class="pd-msg ai"><span class="pd-ai">✦ REVORA AI</span>${esc(SCRIPT.reply)}</div>${SCRIPT.items.map(i => `<div class="pd-item show"><img src="${i.img}" alt="" width="44" height="44"><div><b>${esc(i.t)}</b><small>${esc(i.why)}</small></div><em>${money(i.p)}</em></div>`).join('')}<div class="pd-total show"><span>Total <b>${money(total)}</b></span><span>Left <b>${money(500000 - total)}</b></span></div><div class="pd-pay show"><span>Pay with</span><i>Paystack</i><i>Flutterwave</i><i>Crypto</i></div>`;
    if (reduce) { chat.innerHTML = final(); return; }
    running = true;
    const alive = () => document.body.contains(root);
    while (alive()) {
      if (root.dataset.visible === '0') { await wait(600); continue; }
      chat.innerHTML = ''; input.textContent = ''; root.classList.remove('sent');
      await wait(700);
      for (const ch of SCRIPT.ask) { if (!alive()) return; input.textContent += ch; await wait(55); }
      await wait(450); root.classList.add('sent');
      chat.insertAdjacentHTML('beforeend', `<div class="pd-msg me pop">${esc(SCRIPT.ask)}</div>`); input.textContent = '';
      await wait(500);
      chat.insertAdjacentHTML('beforeend', '<div class="pd-msg ai typing-row pop"><div class="typing"><i></i><i></i><i></i></div></div>');
      await wait(1500);
      chat.lastElementChild.outerHTML = `<div class="pd-msg ai pop"><span class="pd-ai">✦ REVORA AI</span>${esc(SCRIPT.reply)}</div>`;
      for (const i of SCRIPT.items) { await wait(650); chat.insertAdjacentHTML('beforeend', `<div class="pd-item pop"><img src="${i.img}" alt="" width="44" height="44"><div><b>${esc(i.t)}</b><small>${esc(i.why)}</small></div><em>${money(i.p)}</em></div>`); }
      await wait(650); chat.insertAdjacentHTML('beforeend', `<div class="pd-total pop"><span>Total <b>${money(total)}</b></span><span>Left <b>${money(500000 - total)}</b></span></div>`);
      await wait(700); chat.insertAdjacentHTML('beforeend', '<div class="pd-pay pop"><span>Pay with</span><i>Paystack</i><i>Flutterwave</i><i>Crypto</i></div>');
      chat.scrollTop = chat.scrollHeight;
      await wait(4200);
    }
    running = false;
  }
  function initDemo() {
    const root = document.getElementById('ai-demo'); if (!root) return;
    if ('IntersectionObserver' in window) new IntersectionObserver(es => es.forEach(e => root.dataset.visible = e.isIntersecting ? '1' : '0')).observe(root);
    demo();
  }
  return { page, initDemo };
})();
