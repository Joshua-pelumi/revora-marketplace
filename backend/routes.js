export default ({ api, json, fail, readBody, currentUserAsync }) => async (req, res, url) => {
  if (!url.pathname.startsWith('/api/revora/')) return false;
  const user = await currentUserAsync(req);
  if (!user) return fail(res, 401, 'Please sign in to continue.');
  const parts = url.pathname.split('/').filter(Boolean);
  const resource = parts[2];
  const allowed = ['listings','requests','orders','conversations','messages','disputes','verifications','reviews'];
  if (!allowed.includes(resource) || !api.resources[resource]) return fail(res, 404, 'Unknown marketplace resource.');
  if (req.method === 'POST') {
    const body = await readBody(req);
    for (const key of ['password','pin','bvn','nin','serialPrivate']) {
      if (key in body) return fail(res, 400, `${key} must be submitted only through its secure verification flow.`);
    }
    if (resource === 'messages') {
      const text = String(body.text || '');
      if (/\b\d{11}\b/.test(text)) return fail(res, 400, 'Do not send an 11-digit identity number in chat.');
      body.safetyWarning = /whatsapp|pay (outside|direct)|bank transfer|my account number|0[789][01]\d{8}/i.test(text);
    }
    if (resource === 'listings') {
      if (!['Phones','Laptops','Tablets'].includes(body.category)) return fail(res, 400, 'Choose a supported device category.');
      if (!(Number(body.price) >= 1000)) return fail(res, 400, 'Enter a valid asking price.');
      body.location = 'Igbo-Ora';
      body.verified = false; body.original = false; body.inspected = false;
      body.verificationStatus = 'pending';
    }
    if (resource === 'orders') {
      body.paymentStatus = 'preview_not_charged';
      body.commissionRate = 0.07;
    }
    if (resource === 'reviews' && !body.orderId) return fail(res, 400, 'A completed order is required for a review.');
    req.revoraBody = body;
  }
  return false;
};
