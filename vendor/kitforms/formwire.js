/* formwire.js v5 -- TAO-1 site forms for pages a kit did NOT wire (F0384 / F0425, engines' c439 JAMES_FORMWIRE). Every form that collects visitor contact
   details either reaches the owner (POST /__tao1/form/<name>) or says honestly that it was saved on this device only. Load it AFTER the page's own script:
     <script src="vendor/kitforms/formwire.js" data-form="contact" defer></script>   (data-form = the inbox name, ^[a-z][a-z0-9_]{0,30}$, default "contact")
   James AI's conditions (10-18), all here:
   - A form is wired only if it collects CONTACT details. A form with ANY refused field is not wired at all (never partly): password, card / cvv / expiry, bank
     (iban, routing, account number, sort code), id numbers (ssn, tax id, national id, passport, driver licence), a date-of-birth FIELD together with a name (v3, P26:
     autocomplete bday*, a name / id that says dob / bday / birth date, a date input labelled with a birth phrase, or an input whose label STARTS with one -- the
     word "birthday" inside a free-text note, e.g. "Anything we should know? (allergies, a birthday ...)", never counts), medical
     (diagnosis, symptoms, medication, prescription, medical history), and any file input -- checked on the field type, name, id, autocomplete, label, placeholder
     and aria-label, in English and the common European languages. Search forms are not wired. Neither is any form on a page that says it is for children under
     13, or a medical / legal / therapy intake (the owner uses a real tool for those). Not wired = the page behaves as it did, plus "Saved on this device only."
   - The visitor is told where the data goes: a line under the form, unless the form already says so: "Your details are sent to the owner of this site."
     Sent = "Sent to the site owner."; a failed send says so ("Your message was not sent. ..."), never "sent".
   - v4 (F2, growth + Master 10-20): the page's OWN sent-or-saved wording follows what this file did. Wired: the page's "saved on this device / nothing is sent"
     lines are hidden (back only if a submit finds no inbox); after a send they never come back. Not sent (refused, no inbox, error): a "sent / received / we'll
     be in touch" line the page shows is replaced by "Saved on this device only, not sent.", and that line stays even if the page replaces the form.
   - A newsletter / subscribe form (only an email and a name) posts to the "subscribe" inbox. The visitor's email is data only; the server keeps the rest of
     the rules (owner-read only, caps, honeypot + time stamp, rate limits, a content-free digest).
   - v5 (apps + Master 10-21): an app's INTERNAL forms are never wired (data-app, inside [data-app] / [data-tao1-results] / #app / a dialog, or any non-contact form on an app page): nothing is sent and nothing is said.
   - v6 (templates2 10-23, Master: a kit's own "sent" line outside the form's scope stayed after a failed send): every wired submit that tries to send ends with ONE
     event on the form, bubbling: 'tao1:result' { sent: true|false, inbox, reason: 'sent'|'error'|'off'|'refusal' } -- a page shows "Sending..." and then its own
     sent / not-sent copy on this event, so it never says both.
   When: AFTER the page's own submit handler (its validation and its own done message stay in charge); posts only if the form is valid. Fixed file: change the
   page, not this. */
(() => {
  if (window.TAO1FormWire) return

  // fd1 (Master 10-18): the "saved on this device only / not sent anywhere yet" notice is for the owner's preview, not for a visitor of a live site. It stays hidden until a submit finds NO inbox (404/405/offline);
  // then it shows, plus a working path for the visitor: an "Email it instead" link (mailto: the page's own real address, the message prefilled). An invented address (.example, example.com/org/net) never gets one.
  // v2 (James AI 10-18): the destination line is scoped to its own class and takes the form's own text colour (no new colours).
  // v7c JAMES_FORMWIRE_LEGIBLE (kits3 10-28, cod-50's break test: "Your details are sent to the owner of this site." at 13.6px on 9 of 10 builds, opacity .75; founder 10-27: labels >= 14px
  // in --ink): with data-legible on this script tag, this file's own lines (.kf-disclose, .tao1-mail, .tao1-wire-note) are >= 14px, fully opaque, in the page's --ink. Without it, as before.
  const LEGIBLE = !!(document.currentScript && document.currentScript.hasAttribute && document.currentScript.hasAttribute('data-legible'))
  try { const st = document.createElement('style'); st.textContent = '.local-note{display:none}html.tao1-off .local-note{display:block}.tao1-mail{display:block;margin:8px 0 0;font-size:.9rem}.kf-disclose{display:block;margin:6px 0 0;font-size:max(14px,.85em)}' + (LEGIBLE ? '.kf-disclose,.tao1-mail,.tao1-wire-note{font-size:max(14px,.85em)!important;opacity:1!important;color:var(--ink,inherit)!important}' : ''); document.head.appendChild(st) } catch (e) {}
  const REAL = (a) => a && !/(^|\.)(example|test|invalid|localhost)$|@(?:[A-Za-z0-9-]+\.)*example\.(?:com|org|net)$/i.test(a)
  const ownerAddr = () => { for (const a of document.querySelectorAll('a[href^="mailto:"]')) { const m = decodeURIComponent((a.getAttribute('href') || '').slice(7).split('?')[0]).split(',')[0].trim(); if (/^[^@\s]+@[^@\s]+\.[A-Za-z]{2,}$/.test(m) && REAL(m)) return m } return '' }
  const offUi = (f, lines) => {
    document.documentElement.classList.add('tao1-off'); for (const n of document.querySelectorAll('[data-tao1hid]')) { n.hidden = false; delete n.dataset.tao1hid }
    f.__tao1off = true; undisclose(f) // v4: no inbox here (the owner's preview) -> the 'sent to the owner' line would be false next to the page's device line
    if (f.__tao1mail) return
    const to = ownerAddr(); if (!to) return
    const body = lines.join('\n').slice(0, 1500); const a = document.createElement('a'); a.className = 'tao1-mail'
    a.href = 'mailto:' + to + '?subject=' + encodeURIComponent(((document.title || 'Message').slice(0, 60)) + ' - message') + '&body=' + encodeURIComponent(body); a.textContent = 'Email it to us instead'
    ;(f.parentNode || document.body).insertBefore(a, (f.__tao1note && f.__tao1note.nextSibling) || f.nextSibling); f.__tao1mail = a
  }
  const me = document.currentScript; const NAME = /^[a-z][a-z0-9_]{0,30}$/
  // v8 JAMES_FORMWIRE_ALL (kits3 11-01, design1 form32: a 33-question form sent 20 answers, the visitor read "Sent to the site owner.", 13 answers were lost). Only with data-all on this
  // script tag (without it, v7 exactly): EVERY answer is sent, each under its own key (a repeated or 40-char-cut label gets " 2", " 3" ..., never joined), keys in the relay's name
  // pattern (^[A-Za-z][A-Za-z0-9_ .-]{0,39}$: accents folded, a leading "1. " dropped -- a key outside it is silently not stored). More answers than data-max (default 20 = the relay's
  // field cap) = nothing is sent and the visitor reads the not-sent line, as on an error.
  const ALL = !!(me && me.hasAttribute && me.hasAttribute('data-all'))
  const MAX = (() => { const n = Number(me && me.getAttribute && me.getAttribute('data-max')); return Number.isInteger(n) && n > 0 && n <= 500 ? n : 20 })()
  // JAMES_FORMWIRE_INTAKE_NARROW (kits3 11-01, Master: keep the sensitive-intake rule, stop refusing pet / event / booking intakes): with data-intake-narrow on the tag, the page
  // phrase refuses only when it names a sensitive domain ("client intake" / "client questionnaire" alone no longer does); field words are unchanged.
  const NARROW = !!(me && me.hasAttribute && me.hasAttribute('data-intake-narrow'))
  // refused fields, on the words around each field (case-insensitive; English + es / fr / de / pt / it)
  const REFUSED = new RegExp([
    'pass ?word', 'passwd', 'passcode', 'contrase(?:ñ|n)a', 'mot de passe', 'passwort', 'senha', '\\bpin\\b',
    'card ?(?:number|no\\b|num\\b|holder)', 'credit ?card', 'debit ?card', 'cc-?(?:num|number|exp|csc)', '\\bcvv2?\\b', '\\bcvc\\b', 'security code', 'expir', '\\bexp(?:iry)? ?date\\b', 'caducidad', 'vencimiento', 'tarjeta', 'carte bancaire', 'kreditkarte', 'cart(?:ã|a)o',
    '\\biban\\b', '\\bbic\\b', '\\bswift\\b', 'routing', 'account ?(?:number|no)', 'sort ?code', 'bank ?(?:account|details)', 'cuenta bancaria', 'compte bancaire', 'bankverbindung',
    '\\bssn\\b', 'social security', 'tax ?(?:id|number)', '\\b(?:tin|ein|itin)\\b', 'national ?(?:id|insurance)', 'passport', 'driver.?s? ?licen[cs]e', 'licen[cs]e ?number', '\\b(?:dni|nie|nif|cpf|nir)\\b', 'personalausweis', 'steuer',
    'diagnos', 'symptom', 's(?:í|i)ntoma', 'medica(?:tion|ment|mento)', 'prescription', 'receta', 'medical ?(?:history|condition|record)', 'health ?(?:condition|history)', 'krankheit'
  ].join('|'), 'i')
  // v8 PET FIELDS (kits3 11-02, Master; t1 witness fw32a: a dog kennel's intake was never wired because two DOG questions said "Medication" / "Any ongoing health condition?"):
  // with data-intake-narrow, a medical FIELD word on a clearly animal-care page (2+ animal-care phrases: kennel, cattery, groomer, vet clinic, pet sitter, stables, livestock ...) is about
  // the animal and does not refuse the form. A field that asks about a PERSON's health (you / your, except "your dog|cat|pet ...", owner's, guardian, human, emergency medical) still
  // refuses, and so does a field that also hits another refused kind (card, bank, id number, password). Mixed form = refused (any one such field refuses it).
  const PET_FIELD_OK = (() => { const PF_MED = /diagnos|symptom|s(?:í|i)ntoma|medica(?:tion|ment|mento)|prescription|receta|medical ?(?:history|condition|record)|health ?(?:condition|history)|krankheit/i; const PF_MEDG = new RegExp(PF_MED.source, 'gi'); const PF_ANIMAL = /\b(?:kennels?|cattery|catteries|dog (?:boarding|daycare|day care|walk(?:er|ing)|groom\w*|sitt\w*|train\w*)|pet (?:sitt\w*|care|boarding|groom\w*|hotel|resort|insurance)|groom(?:er|ing) (?:salon|studio)|dog groom\w*|veterinar\w*|vet (?:practice|clinic|surgery)|stables?|livery|equine|livestock|puppy (?:training|class\w*|school))\b/gi; const PF_PERSON = /\b(?:you|yourself|your(?!\s+(?:dog|cat|pet|puppy|kitten|horse|pony|animal|rabbit|bird)s?\b)|owner'?s?|guardian|human|emergency medical)\b/i; return (w, page) => (String(page).match(PF_ANIMAL) || []).length >= 2 && PF_MED.test(w) && !PF_PERSON.test(w) && !REFUSED.test(String(w).replace(PF_MEDG, ' ')) })()
  const BIRTH = /date of birth|birth ?date|\bdob\b|birthday|fecha de nacimiento|date de naissance|geburtsdatum|data de nascimento|data di nascita/i
  const PERSON = /\bname\b|nombre|\bnom\b|vorname|nachname|\bnome\b/i
  // v3 (P26 10-20): a DOB FIELD, not a word. BIRTH anywhere in the text decided before, so a booking form's notes box ("... a birthday, a high chair") was never wired.
  const DOB_NAME = /\bdob\b|\bbday\b|birth ?date|date ?of ?birth|^birthday$|nacimiento|naissance|geburtsdatum|nascita|nascimento/i
  const DOB_LABEL = /^\W*(?:date of birth|birth ?date|birthday|\bdob\b|fecha de nacimiento|date de naissance|geburtsdatum|data de nascimento|data di nascita)/i
  const dobField = (e) => /^bday/i.test(e.getAttribute('autocomplete') || '') || DOB_NAME.test(`${e.name || ''}`.replace(/[_-]+/g, ' ').trim()) || DOB_NAME.test(`${e.id || ''}`.replace(/[_-]+/g, ' ').trim()) ||
    (e.tagName !== 'TEXTAREA' && (e.type === 'date' ? BIRTH.test(`${labelOf(e)} ${e.placeholder || ''} ${e.getAttribute('aria-label') || ''}`) : [labelOf(e), e.placeholder, e.getAttribute('aria-label')].some((t) => DOB_LABEL.test(t || ''))))
  // pages whose forms are never wired (page words, not field words)
  const NO_WIRE_PAGE = /\b(?:under|below|younger than)\s*13\b|\bages?\s*(?:[3-9]|1[0-2])\s*(?:-|–|to)\s*(?:[4-9]|1[0-3])\b|\b(?:medical|patient|legal|client|therapy|counsel+ing|psychotherapy|mental health)\s+(?:intake|questionnaire|history form)\b|\bnew patient (?:form|intake|registration)\b/i
  const NO_WIRE_PAGE_NARROW = /\b(?:under|below|younger than)\s*13\b|\bages?\s*(?:[3-9]|1[0-2])\s*(?:-|–|to)\s*(?:[4-9]|1[0-3])\b|\b(?:medical|patient|legal|therapy|counsel+ing|psychotherapy|mental health|tax|financial)\s+(?:intake|questionnaire|history form)\b|\bnew patient (?:form|intake|registration)\b/i
  const SUBSCRIBE = /\b(?:subscribe|newsletter|mailing list|sign up for (?:updates|news|our)|suscr(?:í|i)bete|bolet(?:í|i)n|abonnez|abonnieren|iscriviti)\b/i
  const T0 = String(Date.now())
  const fieldsOf = (f) => [...f.elements].filter((e) => e.name !== '_hp' && e.name !== '_t' && !/^(submit|button|reset|image|hidden)$/i.test(e.type || '') && !e.disabled)
  const labelOf = (e) => ((e.labels && e.labels[0] ? e.labels[0].textContent : '') || e.getAttribute('aria-label') || e.placeholder || '').trim()
  const wordsOf = (e) => `${e.type || ''} ${e.name || ''} ${e.id || ''} ${e.getAttribute('autocomplete') || ''} ${labelOf(e)} ${e.placeholder || ''} ${e.getAttribute('aria-label') || ''}`.replace(/[_-]+/g, ' ')
  const keyOf = (e) => (labelOf(e) || e.name || e.id || '').trim().replace(/[^\p{L}\p{N}_ .-]+/gu, ' ').replace(/\s+/g, ' ').slice(0, 40).trim() || 'field'
  const pageText = () => ((document.body && document.body.innerText) || '').slice(0, 20000)
  // -> null (wire it) or the reason it is not wired
  const refusal = (f) => {
    if (appForm(f)) return 'app' // v5: the app's own form: nothing is sent, nothing is said
    const els = fieldsOf(f)
    if (els.some((e) => e.type === 'password' || e.type === 'file')) return 'field'
    if (els.some((e) => /^cc-/i.test(e.getAttribute('autocomplete') || ''))) return 'field'
    if (els.some((e) => REFUSED.test(wordsOf(e)) && !(NARROW && PET_FIELD_OK(wordsOf(e), pageText())))) return 'field' // v8 PET FIELDS: only with data-intake-narrow
    if (els.some(dobField) && els.some((e) => PERSON.test(wordsOf(e)))) return 'field'
    if (NARROW) return NO_WIRE_PAGE_NARROW.test(pageText()) ? 'page' : null
    if (NO_WIRE_PAGE.test(pageText())) return 'page'
    return null
  }
  const isSearch = (f, els) => f.getAttribute('role') === 'search' || (els.length === 1 && (els[0].type === 'search' || /search|query|^q$/i.test(els[0].name || els[0].id)))
  // a form that already posts to ANOTHER site (Formspree, Mailchimp, a payment page) behaves as the page made it: never sent to two places
  const offOrigin = (f) => { const a = f.getAttribute('action'); if (!a || !a.trim()) return false; try { return new URL(a, location.href).origin !== location.origin } catch { return true } }
  // v5 (apps + Master 10-21): an app's INTERNAL forms are never wired. An HR employee record went to the site's contact inbox ("Sent to the site owner") while the app's own save failed. A form is the app's own when it is
  // marked data-app, sits inside the app shell ([data-app], [data-tao1-results], #app, a dialog), or the page is an app (a records view / app shell) and the form is not a contact-like one. Only a site's own contact, booking, order,
  // enquiry or newsletter form gets "Sent to the site owner" -- on an app page too, when it says so (an id / class / name such as contact-form, booking, order, enquiry).
  const CONTACT_LIKE = /(?:^|[-_ .])(?:contact|enquir(?:y|ies)|inquir(?:y|ies)|booking|book|reserv\w*|order|checkout|quote|rsvp|newsletter|subscribe|feedback|message)(?:$|[-_ .])/i
  const APP_SHELL = '[data-app],[data-tao1-results],#app,dialog,[role=dialog],[role=application],.c-dialog'
  const contactLike = (f) => CONTACT_LIKE.test(`${f.id || ''} ${f.className && f.className.baseVal === undefined ? f.className : ''} ${f.getAttribute('name') || ''} ${f.getAttribute('data-tao1-name') || ''}`)
  const appForm = (f) => { try {
    if (f.hasAttribute('data-app')) return true
    if (contactLike(f)) return false
    if (f.closest && f.closest(APP_SHELL)) return true
    return !!document.querySelector('[data-app],[data-tao1-results]') // an app page: its forms are the app's
  } catch { return false } }
  const eligible = (f) => {
    if (f.hasAttribute('data-tao1-form') || f.hasAttribute('data-tao1-skip') || f.__tao1wire || offOrigin(f) || appForm(f)) return false
    const els = fieldsOf(f); if (!els.length || isSearch(f, els)) return false
    if (!els.some((e) => /^(text|email|tel|textarea|select-one|select-multiple|radio|checkbox|number|date|time|url)$/i.test(e.type || e.tagName))) return false
    // only forms that COLLECT CONTACT DETAILS for the owner (an email or a phone field, or a name with a message box); an app's own forms -- add an item,
    // a chat box, a calculator, a filter -- are the visitor's own data and are never sent to the owner (James AI: nothing beyond contact data by default)
    const contact = els.some((e) => e.type === 'email' || e.type === 'tel' || /e-?mail|phone|\btel\b|mobile|whatsapp|tel(?:é|e)fono|t(?:é|e)l(?:é|e)phone|telefon/i.test(wordsOf(e)))
    const nameAndMessage = els.some((e) => /\bname\b|nombre|\bnom\b|vorname|nachname|\bnome\b/i.test(wordsOf(e))) && els.some((e) => e.tagName === 'TEXTAREA')
    return contact || nameAndMessage
  }
  const formName = (f) => {
    const own = String(f.getAttribute('data-tao1-name') || '').toLowerCase(); if (NAME.test(own)) return own
    const els = fieldsOf(f); const near = `${f.textContent || ''} ${(f.parentNode && f.parentNode.textContent) || ''}`.slice(0, 3000)
    // a newsletter form: an email and at most a name, and subscribe words around it
    if (SUBSCRIBE.test(near) && els.some((e) => e.type === 'email' || /e-?mail/i.test(wordsOf(e))) && els.every((e) => e.type === 'email' || /e-?mail|name|nombre|\bnom\b|consent|agree|checkbox/i.test(wordsOf(e)))) return 'subscribe'
    const n = String(me?.getAttribute('data-form') || 'contact').toLowerCase(); return NAME.test(n) ? n : 'contact'
  }
  const say = (f, msg, kind) => { let p = f.__tao1note; if (!p) { p = document.createElement('p'); p.className = 'tao1-wire-note'; p.setAttribute('role', 'status'); p.style.cssText = 'margin:8px 0 0;font-size:.9rem'; (f.parentNode || document.body).insertBefore(p, f.nextSibling); f.__tao1note = p } p.textContent = msg; p.dataset.kind = kind }
  const saysLocal = (f) => /this device|this browser|on your device|stays here/i.test(((f.parentNode && f.parentNode.textContent) || '').slice(0, 4000))
  const saysDestination = (f) => /\b(?:sent|goes|go) (?:straight |directly )?to (?:the )?(?:owner|us|our team|the team)|only (?:the owner|we) (?:can )?(?:see|read)|owner of this site/i.test(((f.parentNode && f.parentNode.textContent) || '').slice(0, 4000))
  const disclose = (f) => {
    if (f.__tao1disclosed || f.__tao1off || saysDestination(f)) return; f.__tao1disclosed = true
    const p = document.createElement('small'); p.className = 'kf-disclose'
    p.textContent = 'Your details are sent to the owner of this site.'
    // after the submit's own row (its wrapper inside the form), once per wired form
    const btn = f.querySelector('button[type="submit"], input[type="submit"], button:not([type])')
    const row = btn ? (btn.parentNode !== f && btn.parentNode && f.contains(btn.parentNode) ? btn.parentNode : btn) : null
    if (row && row.parentNode) row.parentNode.insertBefore(p, row.nextSibling); else f.appendChild(p)
  }
  // v2d: what the visitor typed, read at the START of the submit (a capture-phase listener runs before the page's own handler, which may save locally and
  // reset the form; reading after it sent an empty message -- the prod witness 10-18). [[key, value, required]] in form order.
  const snapshot = (f) => fieldsOf(f).filter((e) => !((e.type === 'radio' || e.type === 'checkbox') && !e.checked)).map((e) => [keyOf(e), e.type === 'select-multiple' ? [...e.selectedOptions].map((o) => o.value).join(', ') : String(e.value ?? ''), !!e.required])
  async function send (f, snap = snapshot(f)) {
    if (ALL) return sendAll(f, snap)
    const body = new URLSearchParams(); const seen = {}
    for (const [k, v] of snap) { if (!v) continue; seen[k] = seen[k] ? `${seen[k]}, ${v}` : v }
    for (const [k, v] of Object.entries(seen).slice(0, 20)) body.set(k, v.slice(0, 4000))
    body.set('_hp', ''); body.set('_t', f.__tao1t || T0)
    try {
      const r = await fetch('/__tao1/form/' + formName(f), { method: 'POST', headers: { Accept: 'application/json' }, body })
      if (r.status === 404 || r.status === 405) { offUi(f, [...body].filter(([k]) => !/^_/.test(k)).map(([k, v]) => k + ': ' + v)); return { off: true } }
      const j = await r.json().catch(() => ({}))
      return r.ok && j.ok ? { ok: true } : { error: (j.error && j.error.message) || 'Your message was not sent. Please try again.' }
    } catch { offUi(f, [...body].filter(([k]) => !/^_/.test(k)).map(([k, v]) => k + ': ' + v)); return { off: true } }
  }
  const safeKey = (k) => String(k || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9_ .-]+/g, ' ').replace(/^[^A-Za-z]+/, '').replace(/\s+/g, ' ').slice(0, 40).trim()
  const allAnswers = (snap) => { const used = new Set(); const out = []
    for (const [k, v] of snap) { if (!v) continue; const b = safeKey(k) || 'Answer'; let key = b; for (let n = 2; used.has(key); n++) { const sfx = ' ' + n; key = (b + sfx).length <= 40 ? b + sfx : b.slice(0, 40 - sfx.length).trim() + sfx } used.add(key); out.push([key, v]) }
    return out }
  async function sendAll (f, snap) {
    const answers = allAnswers(snap); if (answers.length > MAX) return { error: 'This form has too many answers to send at once. Please contact the owner directly.' } // Master D351 11-01
    const body = new URLSearchParams(); for (const [k, v] of answers) body.set(k, v.slice(0, 4000))
    body.set('_hp', ''); body.set('_t', f.__tao1t || T0)
    try {
      const r = await fetch('/__tao1/form/' + formName(f), { method: 'POST', headers: { Accept: 'application/json' }, body })
      if (r.status === 404 || r.status === 405) { offUi(f, [...body].filter(([k]) => !/^_/.test(k)).map(([k, v]) => k + ': ' + v)); return { off: true } }
      const j = await r.json().catch(() => ({}))
      return r.ok && j.ok ? { ok: true } : { error: (j.error && j.error.message) || 'Your message was not sent. Please try again.' }
    } catch { offUi(f, [...body].filter(([k]) => !/^_/.test(k)).map(([k, v]) => k + ': ' + v)); return { off: true } }
  }
  function wire (f) {
    if (!eligible(f)) return
    f.__tao1wire = true; f.__tao1t = String(Date.now())
    const result = (sent, reason) => { try { f.dispatchEvent(new CustomEvent('tao1:result', { bubbles: true, detail: { sent, inbox: formName(f), reason } })) } catch (e) {} } // v6
    f.addEventListener('submit', (ev) => {
      // registered last, so it runs after the page's own handler; then one tick for the page to mark errors
      // validity as it was when the visitor pressed send (captured before the page's own handler, which may have reset the form)
      const valid = f.__tao1snap ? f.__tao1valid !== false : (typeof f.checkValidity !== 'function' || f.hasAttribute('novalidate') || f.checkValidity())
      if (!valid) { f.__tao1snap = null; return }
      // James AI: fields, steps and page text can appear after load -- the refusal is decided again at the moment of sending
      const why = refusal(f) || (offOrigin(f) ? 'action' : null)
      if (why === 'app') { undisclose(f); return }
      if (why) { undisclose(f); if (!saysLocal(f)) setTimeout(() => say(f, NOT_SENT, 'local'), 0); if (why !== 'action') reconcile(f, false); result(false, why); return }
      setTimeout(async () => {
        const snap = f.__tao1snap || snapshot(f); f.__tao1snap = null
        if (f.querySelector('[aria-invalid="true"]') || snap.some(([, v, req]) => req && !String(v || '').trim()) || !snap.some(([, v]) => String(v || '').trim())) return
        const r = await send(f, snap)
        // the page's own 'saved on this device' note is no longer true once the owner has it
        if (r.ok) { hideLocalStatus(f); say(f, 'Sent to the site owner.', 'sent'); for (const n of (f.parentNode || document).querySelectorAll('.local-note')) n.hidden = true; reconcile(f, true); result(true, 'sent') }
        else if (r.error) { say(f, r.error, 'error'); reconcile(f, false, true); result(false, 'error') }
        else { if (!saysLocal(f)) say(f, NOT_SENT, 'local'); reconcile(f, false); result(false, 'off') }
        f.__tao1t = String(Date.now())
      }, 0)
      // a bare form would reload the page and lose the message
      if (!ev.defaultPrevented && !f.getAttribute('action')) ev.preventDefault()
    })
    if (!refusal(f)) { disclose(f); hideDeviceLines(f) }
  }
  const undisclose = (f) => { for (const n of f.querySelectorAll('.kf-disclose')) n.remove(); f.__tao1disclosed = false }
  // the destination line follows the refusal as the form changes (a field or an age line added later takes it away; nothing else adds one back early)
  const recheck = () => { for (const f of document.querySelectorAll('form')) { if (!f.__tao1wire) continue; if (refusal(f) || offOrigin(f)) undisclose(f); else if (!f.__tao1disclosed) disclose(f) } }
  // the page's own status text that says the message stayed on the device / was not sent (true before the owner had it; not after a send)
  const LOCAL_STATUS = /this device|this browser|on your device|nothing (?:was |is |has been )?sent|not sent anywhere|nothing leaves|stays here|saved locally/i
  // only the form's own status elements and the 3 elements right after it; never inside a header / footer / nav; at most 3 hidden (James AI v2d read)
  const hideLocalStatus = (f) => {
    const near = [...f.querySelectorAll('[role="status"], .status, .note, .form-status, .form-note, .local-note')]
    for (let n = f.nextElementSibling, i = 0; n && i < 3; n = n.nextElementSibling, i++) near.push(n)
    let hidden = 0
    for (const n of near) {
      if (hidden >= 3) break
      if (n === f.__tao1note || n.classList.contains('kf-disclose') || n.querySelector('form, input, button, a') || n.closest('header, footer, nav')) continue
      if (LOCAL_STATUS.test(n.textContent || '') && (n.textContent || '').length < 400) { n.hidden = true; hidden++ }
    }
  }
  // v4 (F2): the wording follows the wiring. Scope = the form's own section (never header / footer / nav); candidates = short text-only elements (< 400 chars,
  // no form controls or links, no block children); at most 4 changed per pass. A line that already says device-only / not sent is honest and never "fixed".
  const NOT_SENT = 'Saved on this device only, not sent.'
  // v7 (kits3 10-28, cod-50's T45 bakery + Master): a page that shows a PRE-WRITTEN success panel ("Thank you -- your message is in.", hidden until submit) whatever the send did.
  // Only with data-reveal on this script tag (JAMES_FORMWIRE_REVEAL; without it v7 = v6): on a send that did not reach the owner, a claim line that was hidden at the
  // submit and shows now counts as changed; the claim words also cover "your message is in / is logged / we've got your ..."; and a claim line is hidden (not rewritten) when
  // "not sent" already shows there (this file's own note or a line it fixed), so the visitor reads it once.
  const REVEAL = !!(me && me.hasAttribute && me.hasAttribute('data-reveal'))
  const SENT_CLAIM_WIDE = /\b(?:message|request|order|inquiry|enquiry|booking|note|details|question)\s+(?:is|has been|was)\s+(?:in|logged|recorded|noted|through|with us|on (?:its|the) way)\b|\bwe(?:'|\u2019| ha)ve (?:got|received) (?:it|your)\b|\b(?:got|have) your (?:message|request|order|note|inquiry|enquiry)\b/i
  // the box that showed only for this submit (a success panel) and has nothing left to say once its claim lines are hidden goes too; a box that was visible before the submit stays
  const emptyBox = (f, r, n) => { for (let a = n.parentElement; a && a !== r && !a.contains(f); a = a.parentElement) { if (f.__tao1hiddenBox && f.__tao1hiddenBox.has(a) && !(a.innerText || '').trim()) { a.hidden = true; a.dataset.tao1hid = '1'; return } } }
  const shownNow = (n) => !n.closest('[hidden]') && (typeof n.checkVisibility === 'function' ? n.checkVisibility() : n.offsetParent !== null)
  const SENT_CLAIM = /\b(?<!not |never |n't |n\u2019t )(?:sent|received|submitted)\b|\b(?:we(?:'|\u2019| wi)ll (?:be in touch|get back|reply|call|confirm)|(?:you(?:'|\u2019| a)re|is|are|been) (?:booked|confirmed|registered))\b/i
  const scopeOf = (f) => { const s = f.closest('section, article, [role="dialog"], dialog'); return s && !s.matches('body, main, html') ? s : (f.parentNode || document.body) }
  const OURS = '.tao1-wire-note, .kf-disclose, .tao1-mail'
  const lines = (root) => !root ? [] : [...root.querySelectorAll('p, span, small, div, h2, h3, h4, strong, em, li, output, [role="status"], [role="alert"]')].filter((n) => {
    if (n.closest('header, footer, nav, label, ' + OURS) || n.querySelector('form, input, select, textarea, button, a, p, div, section, ul, ol, li, h1, h2, h3, h4, table')) return false
    const t = (n.textContent || '').trim(); return t.length > 0 && t.length < 400
  })
  const hideDeviceLines = (f) => { let k = 0; for (const n of [...lines(scopeOf(f)), ...lines(f)]) { if (k >= 4) break; if (!n.hidden && LOCAL_STATUS.test(n.textContent || '')) { n.hidden = true; n.dataset.tao1hid = '1'; k++ } } }
  const reconcile = (f, sent, keepNote) => {
    const root = f.isConnected ? scopeOf(f) : (f.__tao1root && f.__tao1root.isConnected ? f.__tao1root : null)
    const pass = () => {
      const r = f.isConnected ? scopeOf(f) : root; if (!r) return
      let k = 0
      for (const n of lines(r)) {
        if (k >= 4) break; const t = n.textContent || ''
        if (sent && !n.hidden && LOCAL_STATUS.test(t)) { n.hidden = true; k++ }
        else if (!sent && (SENT_CLAIM.test(t) || (REVEAL && SENT_CLAIM_WIDE.test(t))) && !LOCAL_STATUS.test(t) && (!(f.__tao1before && f.__tao1before.get(n) === t) || (REVEAL && f.__tao1hidden && f.__tao1hidden.has(n) && shownNow(n)))) {
          if (REVEAL && [...r.querySelectorAll('[data-tao1fixed], .tao1-wire-note'), f.__tao1note].some((x) => x && x !== n && x.isConnected && shownNow(x) && (x.textContent || '').trim() === NOT_SENT)) { n.hidden = true; n.dataset.tao1hid = '1'; emptyBox(f, r, n) } else { n.textContent = NOT_SENT; n.dataset.tao1fixed = '1' }
          k++
        }
      }
      if (!sent && !keepNote) {
        const shown = [...r.querySelectorAll('*')].some((n) => !n.closest('[hidden]') && n.childElementCount === 0 && /saved on this device|this device only|not sent/i.test(n.textContent || ''))
        if (!shown) { const p = document.createElement('p'); p.className = 'tao1-wire-note'; p.setAttribute('role', 'status'); p.style.cssText = 'margin:8px 0 0;font-size:.9rem'; p.textContent = NOT_SENT; p.dataset.kind = 'local'; r.appendChild(p); if (f.isConnected) f.__tao1note = p }
      }
    }
    for (const ms of [120, 900, 2000]) setTimeout(pass, ms)
  }
  // capture phase: runs before the page's own submit handler, whatever order the scripts loaded in
  // a REFUSED or off-origin form is never read: its values (a password, a card) are never copied anywhere (James AI v2d read)
  document.addEventListener('submit', (ev) => { const f = ev.target; if (!f || !f.__tao1wire) return; f.__tao1root = scopeOf(f); f.__tao1before = new Map(lines(f.__tao1root).map((n) => [n, n.textContent])); if (REVEAL) { f.__tao1hidden = new Set(lines(f.__tao1root).filter((n) => !shownNow(n))); f.__tao1hiddenBox = new Set([...f.__tao1root.querySelectorAll('*')].filter((n) => !n.contains(f) && !shownNow(n))) } if (refusal(f) || offOrigin(f)) { f.__tao1snap = null; return } f.__tao1snap = snapshot(f); f.__tao1valid = typeof f.checkValidity !== 'function' || f.hasAttribute('novalidate') || f.checkValidity() }, true)
  const scan = () => { for (const f of document.querySelectorAll('form')) wire(f); recheck() }
  window.TAO1FormWire = { scan, eligible, refusal, formName, send }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', scan); else scan()
  new MutationObserver(() => scan()).observe(document.documentElement, { childList: true, subtree: true })
})()
