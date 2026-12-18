import { Router } from 'express';
import { db, getSettings, DEFAULT_SETTINGS } from '../db.js';
import { withImage, withMedia, removeImage, removeMedia } from '../uploads.js';
import {
  hashPassword, verifyPassword, adminCount, createSession, destroySession, currentAdmin, requireAdmin,
  loginBlocked, recordLoginFailure, clearLoginFailures,
} from '../auth.js';
import { CAKE_GROUPS } from '../cake-groups.js';
import { normalizeOptions, parseOptions } from '../menu-options.js';
import { getAllCards, parseCard, awardStampsForOrder, adminStampCustomer, normalizePhone } from '../loyalty.js';
import { HttpError, bad, text, int, money, bool, hexColor, url, email, whatsappNumber, mediaPathOrUrl } from '../validate.js';

export const router = Router();

// ---------- Account ----------

router.get('/status', (req, res) => {
  res.json({ setupNeeded: adminCount() === 0, admin: currentAdmin(req) });
});

// Creates the first admin account. Only works while no admin exists yet.
router.post('/setup', (req, res) => {
  if (adminCount() > 0) throw new HttpError(403, 'An admin account already exists. Please log in.');
  const { username, password } = credentials(req.body);
  const { lastInsertRowid } = db.prepare('INSERT INTO admins (username, password_hash) VALUES (?, ?)')
    .run(username, hashPassword(password));
  createSession(res, Number(lastInsertRowid));
  res.status(201).json({ ok: true });
});

router.post('/login', (req, res) => {
  if (loginBlocked(req.ip)) throw new HttpError(429, 'Too many failed attempts. Please wait 15 minutes and try again.');
  const username = text(req.body?.username, 'Username', { required: true, max: 40 });
  const password = text(req.body?.password, 'Password', { required: true, max: 200 });
  const admin = db.prepare('SELECT id, password_hash FROM admins WHERE username = ?').get(username);
  if (!admin || !verifyPassword(password, admin.password_hash)) {
    recordLoginFailure(req.ip);
    throw new HttpError(401, 'Wrong username or password.');
  }
  clearLoginFailures(req.ip);
  createSession(res, admin.id);
  res.json({ ok: true });
});

router.post('/logout', (req, res) => {
  destroySession(req, res);
  res.json({ ok: true });
});

router.use(requireAdmin);

router.post('/password', (req, res) => {
  const current = text(req.body?.current_password, 'Current password', { required: true, max: 200 });
  const row = db.prepare('SELECT password_hash FROM admins WHERE id = ?').get(req.admin.id);
  if (!verifyPassword(current, row.password_hash)) throw bad('Current password is wrong.');
  const { password } = credentials({ username: req.admin.username, password: req.body?.new_password });
  db.prepare('UPDATE admins SET password_hash = ? WHERE id = ?').run(hashPassword(password), req.admin.id);
  db.prepare('DELETE FROM sessions WHERE admin_id = ?').run(req.admin.id);
  createSession(res, req.admin.id);
  res.json({ ok: true });
});

function credentials(body) {
  const username = text(body?.username, 'Username', { required: true, max: 40 });
  if (!/^[a-zA-Z0-9_.-]{3,40}$/.test(username)) throw bad('Username must be 3–40 letters, numbers, dots, dashes or underscores.');
  const password = typeof body?.password === 'string' ? body.password : '';
  if (password.length < 8) throw bad('Password must be at least 8 characters.');
  if (password.length > 200) throw bad('Password is too long.');
  return { username, password };
}

// Badge counts for the dashboard tabs.
router.get('/counts', (req, res) => {
  res.json({
    newOrders: db.prepare("SELECT COUNT(*) AS n FROM orders WHERE status = 'new'").get().n,
    unreadMessages: db.prepare('SELECT COUNT(*) AS n FROM messages WHERE is_read = 0').get().n,
  });
});

// ---------- Orders ----------

const STATUSES = ['new', 'confirmed', 'baking', 'ready', 'completed', 'cancelled'];

router.get('/orders', (req, res) => {
  const filter = String(req.query.status || 'active');
  let orders;
  if (filter === 'active') {
    orders = db.prepare(`
      SELECT * FROM orders WHERE status IN ('new', 'confirmed', 'baking', 'ready') ORDER BY pickup_date, pickup_time LIMIT 300
    `).all();
  } else if (STATUSES.includes(filter)) {
    orders = db.prepare('SELECT * FROM orders WHERE status = ? ORDER BY created_at DESC LIMIT 300').all(filter);
  } else {
    orders = db.prepare('SELECT * FROM orders ORDER BY created_at DESC LIMIT 300').all();
  }
  const items = db.prepare('SELECT name, unit_price_cents, quantity, details FROM order_items WHERE order_id = ? ORDER BY id');
  for (const o of orders) {
    o.items = items.all(o.id).map((i) => ({ ...i, details: JSON.parse(i.details) }));
  }
  const counts = Object.fromEntries(
    db.prepare('SELECT status, COUNT(*) AS n FROM orders GROUP BY status').all().map((r) => [r.status, r.n]),
  );
  res.json({ orders, counts });
});

router.patch('/orders/:id', (req, res) => {
  const status = String(req.body?.status);
  if (!STATUSES.includes(status)) throw bad('Unknown status.');
  const orderId = int(req.params.id, 'Order');
  const { changes } = db.prepare('UPDATE orders SET status = ? WHERE id = ?').run(status, orderId);
  if (!changes) throw new HttpError(404, 'Order not found.');
  let loyalty = { awarded: 0, details: [] };
  if (status === 'confirmed' || status === 'completed') {
    loyalty = awardStampsForOrder(orderId);
  }
  res.json({ ok: true, loyalty });
});

// Image uploads (menu items and gallery) use the shared helpers in src/uploads.js.

const sortOrder = (value) => (value === undefined || value === '' ? 0 : int(value, 'Sort order', { max: 9999 }));

// ---------- Menu items ----------

function menuItemFields(body) {
  const compareRaw = body.compare_price;
  const f = {
    name: text(body.name, 'Name', { required: true, max: 100 }),
    description: text(body.description, 'Description', { max: 500 }),
    category: text(body.category, 'Category', { max: 60 }) || 'Other',
    price_cents: money(body.price, 'Price'),
    compare_price_cents: compareRaw === undefined || String(compareRaw).trim() === '' ? 0 : money(compareRaw, 'Original price'),
    featured: bool(body.featured) ? 1 : 0,
    offer_badge: text(body.offer_badge, 'Offer badge', { max: 40 }),
    image_url: body.image_url !== undefined ? mediaPathOrUrl(body.image_url, 'Photo URL') : undefined,
    available: bool(body.available) ? 1 : 0,
    sort_order: sortOrder(body.sort_order),
    options: JSON.stringify(normalizeOptions(body.options ?? '[]')),
  };
  // Draft items start at 0.00; don't let one go live without a real price.
  if (f.available && f.price_cents === 0) throw bad(`Set a price for "${f.name}" before showing it on the menu.`);
  return f;
}

const withParsedOptions = (item) => item && { ...item, options: parseOptions(item.options) };

router.get('/menu-items', (req, res) => {
  // Same order as the public menu, so categories appear in the order customers see them.
  res.json(db.prepare('SELECT * FROM menu_items ORDER BY sort_order, name').all().map(withParsedOptions));
});

router.post('/menu-items', ...withImage((req, res) => {
  const f = menuItemFields(req.body ?? {});
  const image = req.file?.filename ?? (f.image_url || null);
  const { lastInsertRowid } = db.prepare(`
    INSERT INTO menu_items (name, description, category, price_cents, compare_price_cents, featured, offer_badge, available, sort_order, options, image)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(f.name, f.description, f.category, f.price_cents, f.compare_price_cents, f.featured, f.offer_badge, f.available, f.sort_order, f.options, image);
  res.status(201).json(withParsedOptions(db.prepare('SELECT * FROM menu_items WHERE id = ?').get(lastInsertRowid)));
}));

router.put('/menu-items/:id', ...withImage((req, res) => {
  const id = int(req.params.id, 'Item');
  const existing = db.prepare('SELECT image FROM menu_items WHERE id = ?').get(id);
  if (!existing) throw new HttpError(404, 'Menu item not found.');
  const f = menuItemFields(req.body ?? {});

  let image = existing.image;
  if (req.file) {
    removeImage(existing.image);
    image = req.file.filename;
  } else if (bool(req.body?.remove_image)) {
    removeImage(existing.image);
    image = null;
  } else if (f.image_url !== undefined && f.image_url !== '') {
    removeImage(existing.image);
    image = f.image_url;
  }

  db.prepare(`
    UPDATE menu_items SET name = ?, description = ?, category = ?, price_cents = ?, compare_price_cents = ?,
                          featured = ?, offer_badge = ?, available = ?, sort_order = ?, options = ?, image = ?
    WHERE id = ?
  `).run(f.name, f.description, f.category, f.price_cents, f.compare_price_cents,
    f.featured, f.offer_badge, f.available, f.sort_order, f.options, image, id);
  res.json(withParsedOptions(db.prepare('SELECT * FROM menu_items WHERE id = ?').get(id)));
}));

router.delete('/menu-items/:id', (req, res) => {
  const id = int(req.params.id, 'Item');
  const existing = db.prepare('SELECT image FROM menu_items WHERE id = ?').get(id);
  if (!existing) throw new HttpError(404, 'Menu item not found.');
  db.prepare('DELETE FROM menu_items WHERE id = ?').run(id);
  removeImage(existing.image);
  res.json({ ok: true });
});

// ---------- Featured Offers Slider ----------

const TARGET_TYPES = ['product', 'category', 'box', 'none'];

function offerFields(body) {
  const target_type = TARGET_TYPES.includes(String(body.target_type)) ? String(body.target_type) : 'category';
  return {
    title: text(body.title, 'Offer title', { required: true, max: 100 }),
    subtitle: text(body.subtitle, 'Subtitle', { max: 300 }),
    badge: text(body.badge, 'Badge label', { max: 40 }),
    cta_text: text(body.cta_text, 'Button label', { max: 40 }) || 'Explore',
    target_type,
    target_value: target_type === 'none' ? '' : text(body.target_value, 'Target value', { max: 120 }),
    image_url: mediaPathOrUrl(body.image_url, 'Offer image URL'),
    available: bool(body.available) ? 1 : 0,
    sort_order: sortOrder(body.sort_order),
  };
}

router.get('/offers', (req, res) => {
  res.json(db.prepare('SELECT * FROM offers ORDER BY sort_order, id').all());
});

router.post('/offers', ...withImage((req, res) => {
  const f = offerFields(req.body ?? {});
  const image = req.file?.filename ?? f.image_url;
  const { lastInsertRowid } = db.prepare(`
    INSERT INTO offers (title, subtitle, badge, image, cta_text, target_type, target_value, available, sort_order)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(f.title, f.subtitle, f.badge, image, f.cta_text, f.target_type, f.target_value, f.available, f.sort_order);
  res.status(201).json(db.prepare('SELECT * FROM offers WHERE id = ?').get(lastInsertRowid));
}));

router.put('/offers/:id', ...withImage((req, res) => {
  const id = int(req.params.id, 'Offer');
  const existing = db.prepare('SELECT image FROM offers WHERE id = ?').get(id);
  if (!existing) throw new HttpError(404, 'Offer not found.');
  const f = offerFields(req.body ?? {});

  let image = existing.image;
  if (req.file) {
    removeImage(existing.image);
    image = req.file.filename;
  } else if (bool(req.body?.remove_image)) {
    removeImage(existing.image);
    image = '';
  } else if (f.image_url) {
    if (f.image_url !== existing.image) removeImage(existing.image);
    image = f.image_url;
  }

  db.prepare(`
    UPDATE offers SET title = ?, subtitle = ?, badge = ?, image = ?, cta_text = ?,
                      target_type = ?, target_value = ?, available = ?, sort_order = ?
    WHERE id = ?
  `).run(f.title, f.subtitle, f.badge, image, f.cta_text, f.target_type, f.target_value, f.available, f.sort_order, id);
  res.json(db.prepare('SELECT * FROM offers WHERE id = ?').get(id));
}));

router.delete('/offers/:id', (req, res) => {
  const id = int(req.params.id, 'Offer');
  const existing = db.prepare('SELECT image FROM offers WHERE id = ?').get(id);
  if (!existing) throw new HttpError(404, 'Offer not found.');
  db.prepare('DELETE FROM offers WHERE id = ?').run(id);
  removeImage(existing.image);
  res.json({ ok: true });
});

// ---------- Onboarding Background Media (Videos & Images) ----------

function inferMediaType(explicitType, file, mediaUrl) {
  if (file?.mimetype?.startsWith('video/')) return 'video';
  if (file) return 'image';
  if (explicitType === 'video' || explicitType === 'image') return explicitType;
  if (/\.(mp4|webm|mov)(\?.*)?$/i.test(mediaUrl || '')) return 'video';
  return 'image';
}

router.get('/onboarding', (req, res) => {
  res.json(db.prepare('SELECT * FROM onboarding_slides ORDER BY sort_order, id').all());
});

router.post('/onboarding', ...withMedia((req, res) => {
  const body = req.body ?? {};
  const mediaUrl = req.file?.filename ?? mediaPathOrUrl(body.media_url, 'Media URL or preset');
  if (!mediaUrl) throw bad('Upload an image/video file or choose a preset background path.');
  const mediaType = inferMediaType(String(body.media_type || ''), req.file, mediaUrl);
  const caption = text(body.caption, 'Caption', { max: 140 });
  const available = body.available === undefined ? 1 : (bool(body.available) ? 1 : 0);
  const sort = sortOrder(body.sort_order);

  const { lastInsertRowid } = db.prepare(`
    INSERT INTO onboarding_slides (media_type, media_url, caption, available, sort_order)
    VALUES (?, ?, ?, ?, ?)
  `).run(mediaType, mediaUrl, caption, available, sort);
  res.status(201).json(db.prepare('SELECT * FROM onboarding_slides WHERE id = ?').get(lastInsertRowid));
}));

router.put('/onboarding/:id', ...withMedia((req, res) => {
  const id = int(req.params.id, 'Slide');
  const existing = db.prepare('SELECT * FROM onboarding_slides WHERE id = ?').get(id);
  if (!existing) throw new HttpError(404, 'Onboarding slide not found.');

  const body = req.body ?? {};
  let mediaUrl = existing.media_url;
  if (req.file) {
    removeMedia(existing.media_url);
    mediaUrl = req.file.filename;
  } else if (body.media_url !== undefined && String(body.media_url).trim() !== '') {
    const nextUrl = mediaPathOrUrl(body.media_url, 'Media URL or preset');
    if (nextUrl && nextUrl !== existing.media_url) removeMedia(existing.media_url);
    mediaUrl = nextUrl || existing.media_url;
  }

  const mediaType = inferMediaType(String(body.media_type || ''), req.file, mediaUrl);
  const caption = body.caption !== undefined ? text(body.caption, 'Caption', { max: 140 }) : existing.caption;
  const available = body.available !== undefined ? (bool(body.available) ? 1 : 0) : existing.available;
  const sort = body.sort_order !== undefined ? sortOrder(body.sort_order) : existing.sort_order;

  db.prepare(`
    UPDATE onboarding_slides SET media_type = ?, media_url = ?, caption = ?, available = ?, sort_order = ?
    WHERE id = ?
  `).run(mediaType, mediaUrl, caption, available, sort, id);
  res.json(db.prepare('SELECT * FROM onboarding_slides WHERE id = ?').get(id));
}));

router.delete('/onboarding/:id', (req, res) => {
  const id = int(req.params.id, 'Slide');
  const existing = db.prepare('SELECT media_url FROM onboarding_slides WHERE id = ?').get(id);
  if (!existing) throw new HttpError(404, 'Onboarding slide not found.');
  db.prepare('DELETE FROM onboarding_slides WHERE id = ?').run(id);
  removeMedia(existing.media_url);
  res.json({ ok: true });
});

// ---------- Cake options ----------

function cakeOptionFields(body) {
  const group = CAKE_GROUPS.find((g) => g.key === String(body.type));
  if (!group) throw bad('Unknown option type.');
  const visual = text(body.visual, 'Look in 3D', { max: 20 });
  if (visual && !(group.visuals || []).includes(visual)) throw bad('That 3D look isn\'t available for this group.');
  return {
    type: group.key,
    name: text(body.name, 'Name', { required: true, max: 80 }),
    description: text(body.description, 'Description', { max: 200 }),
    price_cents: money(body.price, group.key === 'size' ? 'Price' : 'Extra charge'),
    color: group.color ? hexColor(body.color, 'Color') : '',
    visual,
    available: bool(body.available) ? 1 : 0,
    sort_order: sortOrder(body.sort_order),
    ...sizeRules(group.key, body),
  };
}

// Sizes carry a price multiplier for add-ons and extra days of notice; other choices say
// whether their price grows with the size.
function sizeRules(type, body) {
  if (type !== 'size') return { price_scale: 1, lead_days: 0, scales: bool(body.scales) ? 1 : 0 };
  const scale = Number(body.price_scale ?? 1);
  if (!Number.isFinite(scale) || scale < 0.25 || scale > 10) throw bad('Add-on price multiplier must be between 0.25 and 10, like 1.5.');
  return {
    price_scale: Math.round(scale * 100) / 100,
    lead_days: body.lead_days === undefined || body.lead_days === '' ? 0 : int(body.lead_days, 'Extra days of notice', { max: 60 }),
    scales: 1,
  };
}

router.get('/cake-options', (req, res) => {
  res.json({
    groups: CAKE_GROUPS,
    options: db.prepare('SELECT * FROM cake_options ORDER BY sort_order, id').all(),
  });
});

router.post('/cake-options', (req, res) => {
  const f = cakeOptionFields(req.body ?? {});
  const { lastInsertRowid } = db.prepare(`
    INSERT INTO cake_options (type, name, description, price_cents, color, visual, available, sort_order, price_scale, scales, lead_days)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(f.type, f.name, f.description, f.price_cents, f.color, f.visual, f.available, f.sort_order, f.price_scale, f.scales, f.lead_days);
  res.status(201).json(db.prepare('SELECT * FROM cake_options WHERE id = ?').get(lastInsertRowid));
});

router.put('/cake-options/:id', (req, res) => {
  const id = int(req.params.id, 'Option');
  const f = cakeOptionFields(req.body ?? {});
  const { changes } = db.prepare(`
    UPDATE cake_options SET type = ?, name = ?, description = ?, price_cents = ?, color = ?, visual = ?, available = ?,
                            sort_order = ?, price_scale = ?, scales = ?, lead_days = ?
    WHERE id = ?
  `).run(f.type, f.name, f.description, f.price_cents, f.color, f.visual, f.available, f.sort_order,
    f.price_scale, f.scales, f.lead_days, id);
  if (!changes) throw new HttpError(404, 'Option not found.');
  res.json(db.prepare('SELECT * FROM cake_options WHERE id = ?').get(id));
});

router.delete('/cake-options/:id', (req, res) => {
  const { changes } = db.prepare('DELETE FROM cake_options WHERE id = ?').run(int(req.params.id, 'Option'));
  if (!changes) throw new HttpError(404, 'Option not found.');
  res.json({ ok: true });
});

// ---------- Gallery ----------

router.get('/gallery', (req, res) => {
  res.json(db.prepare('SELECT * FROM gallery_images ORDER BY sort_order, id DESC').all());
});

router.post('/gallery', ...withImage((req, res) => {
  if (!req.file) throw bad('Please choose a photo to upload.');
  const caption = text(req.body?.caption, 'Caption', { max: 200 });
  const { lastInsertRowid } = db.prepare('INSERT INTO gallery_images (image, caption, sort_order) VALUES (?, ?, ?)')
    .run(req.file.filename, caption, sortOrder(req.body?.sort_order));
  res.status(201).json(db.prepare('SELECT * FROM gallery_images WHERE id = ?').get(lastInsertRowid));
}));

router.put('/gallery/:id', (req, res) => {
  const id = int(req.params.id, 'Photo');
  const caption = text(req.body?.caption, 'Caption', { max: 200 });
  const { changes } = db.prepare('UPDATE gallery_images SET caption = ?, sort_order = ? WHERE id = ?')
    .run(caption, sortOrder(req.body?.sort_order), id);
  if (!changes) throw new HttpError(404, 'Photo not found.');
  res.json(db.prepare('SELECT * FROM gallery_images WHERE id = ?').get(id));
});

router.delete('/gallery/:id', (req, res) => {
  const id = int(req.params.id, 'Photo');
  const existing = db.prepare('SELECT image FROM gallery_images WHERE id = ?').get(id);
  if (!existing) throw new HttpError(404, 'Photo not found.');
  db.prepare('DELETE FROM gallery_images WHERE id = ?').run(id);
  removeImage(existing.image);
  res.json({ ok: true });
});

// ---------- Reviews ----------

function reviewFields(body) {
  return {
    name: text(body.name, 'Name', { required: true, max: 80 }),
    text: text(body.text, 'Review', { required: true, max: 600 }),
    rating: int(body.rating ?? 5, 'Rating', { min: 1, max: 5 }),
    available: bool(body.available) ? 1 : 0,
    sort_order: sortOrder(body.sort_order),
  };
}

router.get('/reviews', (req, res) => {
  res.json(db.prepare('SELECT * FROM reviews ORDER BY sort_order, id DESC').all());
});

router.post('/reviews', (req, res) => {
  const f = reviewFields(req.body ?? {});
  const { lastInsertRowid } = db.prepare('INSERT INTO reviews (name, text, rating, available, sort_order) VALUES (?, ?, ?, ?, ?)')
    .run(f.name, f.text, f.rating, f.available, f.sort_order);
  res.status(201).json(db.prepare('SELECT * FROM reviews WHERE id = ?').get(lastInsertRowid));
});

router.put('/reviews/:id', (req, res) => {
  const id = int(req.params.id, 'Review');
  const f = reviewFields(req.body ?? {});
  const { changes } = db.prepare('UPDATE reviews SET name = ?, text = ?, rating = ?, available = ?, sort_order = ? WHERE id = ?')
    .run(f.name, f.text, f.rating, f.available, f.sort_order, id);
  if (!changes) throw new HttpError(404, 'Review not found.');
  res.json(db.prepare('SELECT * FROM reviews WHERE id = ?').get(id));
});

router.delete('/reviews/:id', (req, res) => {
  const { changes } = db.prepare('DELETE FROM reviews WHERE id = ?').run(int(req.params.id, 'Review'));
  if (!changes) throw new HttpError(404, 'Review not found.');
  res.json({ ok: true });
});

// ---------- FAQ ----------

function faqFields(body) {
  return {
    question: text(body.question, 'Question', { required: true, max: 200 }),
    answer: text(body.answer, 'Answer', { required: true, max: 2000 }),
    available: bool(body.available) ? 1 : 0,
    sort_order: sortOrder(body.sort_order),
  };
}

router.get('/faqs', (req, res) => {
  res.json(db.prepare('SELECT * FROM faqs ORDER BY sort_order, id').all());
});

router.post('/faqs', (req, res) => {
  const f = faqFields(req.body ?? {});
  const { lastInsertRowid } = db.prepare('INSERT INTO faqs (question, answer, available, sort_order) VALUES (?, ?, ?, ?)')
    .run(f.question, f.answer, f.available, f.sort_order);
  res.status(201).json(db.prepare('SELECT * FROM faqs WHERE id = ?').get(lastInsertRowid));
});

router.put('/faqs/:id', (req, res) => {
  const id = int(req.params.id, 'Question');
  const f = faqFields(req.body ?? {});
  const { changes } = db.prepare('UPDATE faqs SET question = ?, answer = ?, available = ?, sort_order = ? WHERE id = ?')
    .run(f.question, f.answer, f.available, f.sort_order, id);
  if (!changes) throw new HttpError(404, 'Question not found.');
  res.json(db.prepare('SELECT * FROM faqs WHERE id = ?').get(id));
});

router.delete('/faqs/:id', (req, res) => {
  const { changes } = db.prepare('DELETE FROM faqs WHERE id = ?').run(int(req.params.id, 'Question'));
  if (!changes) throw new HttpError(404, 'Question not found.');
  res.json({ ok: true });
});

// ---------- Branches ----------

function branchFields(body) {
  return {
    name: text(body.name, 'Branch name', { required: true, max: 60 }),
    address: text(body.address, 'Address', { max: 300 }),
    phone: text(body.phone, 'Phone', { max: 40 }),
    whatsapp: whatsappNumber(body.whatsapp),
    maps_link: url(body.maps_link, 'Google Maps link'),
    available: bool(body.available) ? 1 : 0,
    sort_order: sortOrder(body.sort_order),
  };
}

router.get('/branches', (req, res) => {
  res.json(db.prepare('SELECT * FROM branches ORDER BY sort_order, id').all());
});

router.post('/branches', (req, res) => {
  const f = branchFields(req.body ?? {});
  const { lastInsertRowid } = db.prepare(`
    INSERT INTO branches (name, address, phone, whatsapp, maps_link, available, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(f.name, f.address, f.phone, f.whatsapp, f.maps_link, f.available, f.sort_order);
  res.status(201).json(db.prepare('SELECT * FROM branches WHERE id = ?').get(lastInsertRowid));
});

router.put('/branches/:id', (req, res) => {
  const id = int(req.params.id, 'Branch');
  const f = branchFields(req.body ?? {});
  const { changes } = db.prepare(`
    UPDATE branches SET name = ?, address = ?, phone = ?, whatsapp = ?, maps_link = ?, available = ?, sort_order = ?
    WHERE id = ?
  `).run(f.name, f.address, f.phone, f.whatsapp, f.maps_link, f.available, f.sort_order, id);
  if (!changes) throw new HttpError(404, 'Branch not found.');
  res.json(db.prepare('SELECT * FROM branches WHERE id = ?').get(id));
});

router.delete('/branches/:id', (req, res) => {
  const { changes } = db.prepare('DELETE FROM branches WHERE id = ?').run(int(req.params.id, 'Branch'));
  if (!changes) throw new HttpError(404, 'Branch not found.');
  res.json({ ok: true });
});

// ---------- Contact messages ----------

router.get('/messages', (req, res) => {
  res.json(db.prepare('SELECT * FROM messages ORDER BY created_at DESC, id DESC LIMIT 300').all());
});

router.patch('/messages/:id', (req, res) => {
  const { changes } = db.prepare('UPDATE messages SET is_read = ? WHERE id = ?')
    .run(bool(req.body?.is_read) ? 1 : 0, int(req.params.id, 'Message'));
  if (!changes) throw new HttpError(404, 'Message not found.');
  res.json({ ok: true });
});

router.delete('/messages/:id', (req, res) => {
  const { changes } = db.prepare('DELETE FROM messages WHERE id = ?').run(int(req.params.id, 'Message'));
  if (!changes) throw new HttpError(404, 'Message not found.');
  res.json({ ok: true });
});

// ---------- Settings ----------

router.put('/settings', (req, res) => {
  const body = req.body ?? {};
  const limits = {
    shop_name: 80, hero_title: 120, slogan: 120, tagline: 200, about: 2000, about_story: 5000,
    phone: 40, address: 300, hours: 500, delivery_area: 300,
  };
  const labels = {
    shop_name: 'Shop name', hero_title: 'Headline', about_story: 'Our story', delivery_area: 'Delivery area',
  };
  const updates = {};

  for (const [key, max] of Object.entries(limits)) {
    if (key in body) updates[key] = text(body[key], labels[key] || key.replace('_', ' '), { max, required: key === 'shop_name' });
  }
  if ('email' in body) updates.email = email(body.email);
  if ('instagram' in body) updates.instagram = url(body.instagram, 'Instagram link');
  if ('facebook' in body) updates.facebook = url(body.facebook, 'Facebook link');
  if ('maps_link' in body) updates.maps_link = url(body.maps_link, 'Google Maps link');
  if ('whatsapp' in body) updates.whatsapp = whatsappNumber(body.whatsapp);
  if ('currency' in body) {
    const currency = text(body.currency, 'Currency', { required: true, max: 3 }).toUpperCase();
    try {
      new Intl.NumberFormat('en', { style: 'currency', currency });
    } catch {
      throw bad('Currency must be a 3-letter code like USD, EUR or GBP.');
    }
    updates.currency = currency;
  }
  if ('cake_lead_days' in body) updates.cake_lead_days = String(int(body.cake_lead_days, 'Days of notice', { max: 60 }));
  if ('orders_open' in body) updates.orders_open = bool(body.orders_open) ? '1' : '0';
  if ('delivery_enabled' in body) updates.delivery_enabled = bool(body.delivery_enabled) ? '1' : '0';
  if ('delivery_fee' in body) updates.delivery_fee = String(money(body.delivery_fee, 'Delivery fee'));
  if ('delivery_min' in body) updates.delivery_min = String(money(body.delivery_min === '' ? '0' : body.delivery_min, 'Minimum order for delivery'));

  const save = db.prepare('UPDATE settings SET value = ? WHERE key = ?');
  for (const [key, value] of Object.entries(updates)) {
    if (key in DEFAULT_SETTINGS) save.run(value, key);
  }
  res.json(getSettings());
});

// ---------- Loyalty Stamp Cards ----------

const QUALIFYING_MODES = ['items', 'category', 'any'];
const REWARD_TYPES = ['free_item', 'percent', 'fixed'];

function loyaltyCardFields(body) {
  const qualifying_mode = QUALIFYING_MODES.includes(String(body.qualifying_mode))
    ? String(body.qualifying_mode) : 'items';
  const reward_type = REWARD_TYPES.includes(String(body.reward_type))
    ? String(body.reward_type) : 'free_item';

  let itemIds = [];
  if (qualifying_mode === 'items') {
    const raw = Array.isArray(body.qualifying_item_ids)
      ? body.qualifying_item_ids
      : (() => { try { return JSON.parse(body.qualifying_item_ids || '[]'); } catch { return []; } })();
    itemIds = [...new Set(raw.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    if (!itemIds.length) throw bad('Select at least one qualifying product, or switch to a category / any item.');
  }

  const qualifying_category = qualifying_mode === 'category'
    ? text(body.qualifying_category, 'Qualifying category', { required: true, max: 60 })
    : '';

  const stamps_required = int(body.stamps_required ?? 10, 'Stamps required', { min: 2, max: 20 });

  let reward_item_id = null;
  let reward_value = 0;
  if (reward_type === 'free_item') {
    if (body.reward_item_id !== undefined && body.reward_item_id !== '' && body.reward_item_id !== null) {
      reward_item_id = int(body.reward_item_id, 'Reward item');
    }
  } else if (reward_type === 'percent') {
    reward_value = int(body.reward_value, 'Discount percentage', { min: 1, max: 100 });
  } else if (reward_type === 'fixed') {
    reward_value = money(body.reward_value, 'Discount amount');
    if (reward_value <= 0) throw bad('Discount amount must be greater than 0.');
  }

  return {
    title: text(body.title, 'Card title', { required: true, max: 100 }),
    subtitle: text(body.subtitle, 'Subtitle', { max: 240 }),
    stamps_required,
    qualifying_mode,
    qualifying_item_ids: JSON.stringify(itemIds),
    qualifying_category,
    reward_type,
    reward_item_id,
    reward_value,
    reward_label: text(body.reward_label, 'Reward label', { max: 100 }),
    badge_text: text(body.badge_text, 'Product badge', { max: 30 }) || '+1 Stamp',
    active: bool(body.active) ? 1 : 0,
    sort_order: sortOrder(body.sort_order),
  };
}

router.get('/loyalty/cards', (req, res) => {
  res.json(getAllCards());
});

router.post('/loyalty/cards', (req, res) => {
  const f = loyaltyCardFields(req.body ?? {});
  const { lastInsertRowid } = db.prepare(`
    INSERT INTO loyalty_cards (
      title, subtitle, stamps_required, qualifying_mode, qualifying_item_ids,
      qualifying_category, reward_type, reward_item_id, reward_value,
      reward_label, badge_text, active, sort_order
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    f.title, f.subtitle, f.stamps_required, f.qualifying_mode, f.qualifying_item_ids,
    f.qualifying_category, f.reward_type, f.reward_item_id, f.reward_value,
    f.reward_label, f.badge_text, f.active, f.sort_order,
  );
  res.status(201).json(parseCard(db.prepare('SELECT * FROM loyalty_cards WHERE id = ?').get(lastInsertRowid)));
});

router.put('/loyalty/cards/:id', (req, res) => {
  const id = int(req.params.id, 'Loyalty card');
  if (!db.prepare('SELECT 1 FROM loyalty_cards WHERE id = ?').get(id)) {
    throw new HttpError(404, 'Loyalty card not found.');
  }
  const f = loyaltyCardFields(req.body ?? {});
  db.prepare(`
    UPDATE loyalty_cards
    SET title = ?, subtitle = ?, stamps_required = ?, qualifying_mode = ?, qualifying_item_ids = ?,
        qualifying_category = ?, reward_type = ?, reward_item_id = ?, reward_value = ?,
        reward_label = ?, badge_text = ?, active = ?, sort_order = ?
    WHERE id = ?
  `).run(
    f.title, f.subtitle, f.stamps_required, f.qualifying_mode, f.qualifying_item_ids,
    f.qualifying_category, f.reward_type, f.reward_item_id, f.reward_value,
    f.reward_label, f.badge_text, f.active, f.sort_order, id,
  );
  res.json(parseCard(db.prepare('SELECT * FROM loyalty_cards WHERE id = ?').get(id)));
});

router.delete('/loyalty/cards/:id', (req, res) => {
  const id = int(req.params.id, 'Loyalty card');
  const { changes } = db.prepare('DELETE FROM loyalty_cards WHERE id = ?').run(id);
  if (!changes) throw new HttpError(404, 'Loyalty card not found.');
  res.json({ ok: true });
});

router.get('/loyalty/members', (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  const cardId = req.query.card_id ? int(req.query.card_id, 'Loyalty card') : null;
  let rows = db.prepare(`
    SELECT w.*, c.title AS card_title, c.stamps_required, c.reward_label, c.reward_type
    FROM loyalty_wallets w
    JOIN loyalty_cards c ON c.id = w.card_id
    ORDER BY w.updated_at DESC, w.id DESC
    LIMIT 200
  `).all();
  if (cardId) rows = rows.filter((r) => r.card_id === cardId);
  if (q) {
    const qDigits = normalizePhone(q) || q;
    rows = rows.filter((r) =>
      String(r.customer_phone).toLowerCase().includes(q)
      || String(r.customer_phone).includes(qDigits)
      || String(r.customer_name || '').toLowerCase().includes(q));
  }
  res.json(rows.map((r) => ({ ...r, can_redeem: r.stamps >= r.stamps_required })));
});

router.post('/loyalty/stamp', (req, res) => {
  const body = req.body ?? {};
  const cardId = int(body.card_id, 'Loyalty card');
  const customerName = text(body.customer_name, 'Customer name', { max: 80 });
  const action = body.action === 'redeem' ? 'redeem' : 'stamp';
  const delta = body.delta === undefined ? 1 : Number(body.delta);
  const note = text(body.note, 'Note', { max: 140 });
  const result = adminStampCustomer({
    cardId,
    rawPhone: body.customer_phone,
    customerName,
    action,
    delta,
    note,
  });
  res.json({ ok: true, ...result });
});

