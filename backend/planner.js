// REVORA AI budget planner: POST /api/ai/plan { budget, goal }
// Picks the best combination of items that are ACTUALLY on REVORA (published listings in the database,
// plus the clearly-labelled sample devices from data.js) inside the visitor's budget.
// The AI only chooses ids and explains; the server re-checks every id, price and the total, so a plan
// can never contain an item that is not listed or go over budget.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const HERE = dirname(fileURLToPath(import.meta.url));

function sampleListings () {
  try {
    const src = readFileSync(join(HERE, '..', 'data.js'), 'utf8');
    const box = { window: {} };
    vm.runInNewContext(src, box, { timeout: 200 });
    return (box.window.REVORA_DATA?.listings || []).map((x) => ({ ...x, sample: true }));
  } catch { return []; }
}

const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

function aiText (r) {
  const j = r?.json;
  const c = j?.text ?? j?.content ?? j?.output ?? j?.answer ?? j?.message?.content ?? j?.choices?.[0]?.message?.content ?? j?.content?.[0]?.text;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((x) => x?.text || '').join('');
  return typeof r?.text === 'string' ? r.text : '';
}
function firstJson (text) {
  const s = String(text || '');
  const a = s.indexOf('{'); const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch { return null; }
}

// Rules-based best fit, used only when the AI service cannot be reached (the page says so).
function bestFit (items, budget, goal) {
  const g = goal.toLowerCase();
  const wants = (c) => (c === 'Laptops' && /laptop|work|design|code|school|office|workspace|study|remote/.test(g)) ||
    (c === 'Phones' && /phone|call|whatsapp|camera|social|business|workspace/.test(g)) ||
    (c === 'Tablets' && /tablet|ipad|read|draw|note/.test(g));
  // Needed categories in priority order (laptop first for work), then for each one the best item
  // that still leaves room for the cheapest item of every category still to fill.
  const need = ['Laptops', 'Phones', 'Tablets'].filter(wants);
  const cheapest = (c) => Math.min(...items.filter((x) => x.category === c).map((x) => x.price), Infinity);
  const picks = []; let total = 0;
  const why = (it) => `${it.condition || 'Good'} condition ${it.category === 'Laptops' ? 'laptop' : it.category === 'Phones' ? 'phone' : it.category === 'Tablets' ? 'tablet' : 'item'} that fits your goal and budget.`;
  need.forEach((c, i) => {
    const reserve = need.slice(i + 1).map(cheapest).filter(Number.isFinite).reduce((s, v) => s + v, 0);
    const opts = items.filter((x) => x.category === c && total + x.price + reserve <= budget).sort((a, b) => b.price - a.price);
    const it = opts[0] || items.filter((x) => x.category === c && total + x.price <= budget).sort((a, b) => b.price - a.price)[0];
    if (it) { picks.push({ id: it.id, why: why(it) }); total += it.price; }
  });
  if (!picks.length) {
    const it = items.filter((x) => x.price <= budget).sort((a, b) => b.price - a.price)[0];
    if (it) picks.push({ id: it.id, why: why(it) });
  }
  return { summary: picks.length ? 'Here is the strongest set of listed items that fits your budget.' : 'Nothing listed right now fits that budget.', picks, tips: ['Check battery health and ask for the IMEI or serial before you pay.', 'Meet in a public place in Igbo-Ora for handover and only confirm once the item works.'] };
}

export async function plan ({ store, json, fail, readBody, req, res }) {
  const b = await readBody(req).catch(() => ({}));
  const budget = Math.round(Number(String(b.budget ?? '').replace(/[^\d.]/g, '')));
  const goal = clip(b.goal, 400);
  if (!budget || budget < 1000 || budget > 100_000_000) return fail(res, 400, 'validation', 'Enter a budget in naira, at least ₦1,000');
  if (goal.length < 3) return fail(res, 400, 'validation', 'Tell us what the setup is for');

  const rows = await store.all("SELECT id, title, category, kind, price, condition, description, image, seller, location FROM listings WHERE status = 'published' ORDER BY id DESC LIMIT 120", []);
  const live = rows.map((r) => ({ id: String(r.id), title: r.title, category: r.category || 'Others', kind: r.kind || '', price: Number(r.price) || 0, condition: r.condition || '', description: clip(r.description, 160), seller: r.seller || 'REVORA seller', hasImage: Boolean(r.image), sample: false }));
  const samples = sampleListings().map((x) => ({ id: x.id, title: x.title, category: x.category, kind: '', price: Number(x.price) || 0, condition: x.condition, description: clip(x.description, 160), seller: x.seller, image: x.image, sample: true }));
  const catalogue = [...live, ...samples].filter((x) => x.price > 0);
  const byId = new Map(catalogue.map((x) => [x.id, x]));

  let source = 'ai'; let out = null; let aiError = '';
  if (globalThis.tao1?.ai) {
    const list = catalogue.map((x) => `${x.id} | ${x.title} | ${x.category}${x.kind ? ' (' + x.kind + ')' : ''} | ₦${x.price} | ${x.condition} | ${x.description}`).join('\n');
    const messages = [
      { role: 'system', content: 'You are REVORA\'s shopping planner for a pre-loved marketplace in Igbo-Ora, Nigeria. Choose ONLY from the catalogue ids given. The sum of chosen prices MUST be at or under the budget. Prefer one item per need (do not pick two laptops unless asked). Answer ONLY with JSON: {"summary": "2 short sentences", "picks": [{"id": "...", "why": "one sentence"}], "tips": ["short practical tip", "..."]}. Max 4 picks, max 3 tips. Prices are in naira (₦).' },
      { role: 'user', content: `Budget: ₦${budget}\nGoal: ${goal}\n\nCatalogue (id | title | category | price | condition | notes):\n${list}` }
    ];
    try {
      const r = await globalThis.tao1.ai({ messages, max_tokens: 700 });
      if (r && r.status >= 200 && r.status < 300) out = firstJson(aiText(r));
      else aiError = `AI service answered ${r?.status || 'no response'}`;
    } catch (e) { aiError = 'AI service could not be reached'; }
  } else aiError = 'AI service is not available here';
  if (!out || !Array.isArray(out.picks)) { source = 'match'; out = bestFit(catalogue, budget, goal); }

  // Server-side truth: only real ids, no duplicates, never over budget.
  const picks = []; let total = 0; const used = new Set();
  for (const p of out.picks.slice(0, 6)) {
    const it = byId.get(String(p?.id ?? ''));
    if (!it || used.has(it.id) || total + it.price > budget) continue;
    used.add(it.id); total += it.price;
    picks.push({ id: it.id, title: it.title, category: it.category, price: it.price, condition: it.condition, seller: it.seller, sample: it.sample, image: it.sample ? it.image : (it.hasImage ? `/api/market/cover/${it.id}` : ''), why: clip(p.why, 220) });
  }
  return json(res, 200, {
    budget, goal, source, note: source === 'ai' ? '' : aiError,
    summary: clip(out.summary, 400) || (picks.length ? 'Here is a plan from what is listed now.' : 'Nothing listed right now fits that budget.'),
    picks, total, left: budget - total,
    tips: (Array.isArray(out.tips) ? out.tips : []).slice(0, 3).map((t) => clip(t, 200)).filter(Boolean),
    counts: { live: live.length, samples: samples.length }
  });
}
