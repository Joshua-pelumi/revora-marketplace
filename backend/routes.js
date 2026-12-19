// REVORA marketplace routes.
// The shared catalogue lives here so that EVERY account (and signed-out visitors) sees the same
// published listings from the database, on any device. Writes (create a listing, add photos,
// delist) go through the platform's own /api/listings and /api/photos routes, which enforce the
// access rules in api.json (only the owner can change or delist their listing).
import { plan } from './planner.js';
import { payments } from './payments.js';

const camel = {
  sellerid: 'sellerId', verificationstatus: 'verificationStatus', photocount: 'photoCount',
  created_at: 'createdAt', updated_at: 'updatedAt'
};
const BOOLS = ['verified', 'original', 'inspected'];

function shape (row, me) {
  const o = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === 'owner_id') continue;
    o[camel[k] || k] = BOOLS.includes(k) ? Boolean(v) : v;
  }
  o.id = String(row.id);
  // The seller is ALWAYS the account that created the row (never a value the page sent).
  o.sellerId = row.owner_id == null ? 'revora' : `u${row.owner_id}`;
  o.mine = Boolean(me && row.owner_id != null && Number(row.owner_id) === Number(me.id));
  o.photoCount = Number(row.photocount) || (row.image ? 1 : 0);
  o.rating = row.rating == null ? null : Number(row.rating);
  o.price = Number(row.price) || 0;
  return o;
}

export default ({ store, json, fail, readBody, currentUserAsync }) => async (req, res, url) => {
  const p = url.pathname;
  // AI budget planner (open to signed-out visitors)
  // Bare addresses: GET describes the feature / lists payment methods, POST does the main action
  if (p === '/api/ai' && req.method === 'GET') return json(res, 200, { planner: 'POST /api/ai/plan { budget, goal }', open_to_guests: true });
  if (p === '/api/ai' && req.method === 'POST') return plan({ store, json, fail, readBody, req, res });
  if (p === '/api/pay') {
    const me = await currentUserAsync(req).catch(() => null);
    const sub = new URL(req.method === 'POST' ? '/api/pay/start' : '/api/pay/methods', url);
    return payments({ store, json, fail, readBody, req, res, url: sub, me });
  }
  if (p === '/api/ai/plan') {
    if (req.method !== 'POST') return json(res, 200, { planner: 'POST /api/ai/plan { budget, goal }', open_to_guests: true });
    return plan({ store, json, fail, readBody, req, res });
  }
  // Payments: Paystack, Flutterwave, crypto (guests can pay; the buyer's details travel with the order)
  if (p.startsWith('/api/pay/')) {
    const me = await currentUserAsync(req).catch(() => null);
    return payments({ store, json, fail, readBody, req, res, url, me });
  }
  // A listing's cover photo as an image (listings keep photos as data URLs; the planner and orders link here)
  const cv = p.match(/^\/api\/market\/cover\/(\d+)$/);
  if (cv && req.method === 'GET') {
    const row = await store.get("SELECT image FROM listings WHERE id = ?", [Number(cv[1])]);
    const m = String(row?.image || '').match(/^data:(image\/(?:jpeg|png|webp));base64,(.+)$/);
    if (!m) return fail(res, 404, 'not_found', 'No photo');
    res.writeHead(200, { 'content-type': m[1], 'cache-control': 'public, max-age=300' });
    res.end(Buffer.from(m[2], 'base64'));
    return true;
  }
  if (p !== '/api/market' && !p.startsWith('/api/market/')) return false;
  if (req.method !== 'GET') return fail(res, 405, 'method_not_allowed', 'The marketplace catalogue is read-only here: list an item with POST /api/listings');
  const me = await currentUserAsync(req).catch(() => null);

  // GET /api/market/listings -> every published listing + the caller's own (any status)
  if (p === '/api/market' || p === '/api/market/listings') {
    const rows = me
      ? await store.all("SELECT * FROM listings WHERE status = 'published' OR status IS NULL OR owner_id = ? ORDER BY id DESC LIMIT 300", [me.id])
      : await store.all("SELECT * FROM listings WHERE status = 'published' ORDER BY id DESC LIMIT 300", []);
    return json(res, 200, { items: rows.map((r) => shape(r, me)) });
  }

  // GET /api/market/listings/:id -> one listing with all its photos (up to 4)
  const m = p.match(/^\/api\/market\/listings\/(\d+)$/);
  if (m) {
    const row = await store.get('SELECT * FROM listings WHERE id = ?', [Number(m[1])]);
    if (!row || (row.status && row.status !== 'published' && !(me && Number(row.owner_id) === Number(me.id)))) return fail(res, 404, 'not_found', 'This item is no longer listed');
    const photos = await store.all('SELECT data FROM photos WHERE listingid = ? AND owner_id = ? ORDER BY position ASC, id ASC LIMIT 4', [String(row.id), row.owner_id]);
    const item = shape(row, me);
    item.photos = photos.map((x) => x.data).filter(Boolean);
    if (!item.photos.length && item.image) item.photos = [item.image];
    return json(res, 200, { item });
  }
  return fail(res, 404, 'not_found', 'No such marketplace route');
};
