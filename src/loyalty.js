// Loyalty stamp card domain logic shared by public and admin API routes.
import { db, transaction } from './db.js';
import { bad, HttpError } from './validate.js';

// Normalizes phone numbers so "+961 79 123 456" and "+96179123456" share one loyalty wallet.
export function normalizePhone(raw) {
  const s = String(raw || '').trim();
  const digits = s.replace(/\D/g, '');
  if (digits.length < 6) return '';
  return s.startsWith('+') ? `+${digits}` : digits;
}

export function parseCard(row, menuById = null) {
  if (!row) return null;
  let itemIds = [];
  try {
    const parsed = JSON.parse(row.qualifying_item_ids || '[]');
    if (Array.isArray(parsed)) itemIds = parsed.map(Number).filter((n) => Number.isInteger(n) && n > 0);
  } catch {
    itemIds = [];
  }
  const rewardItem = row.reward_item_id
    ? (menuById ? menuById.get(Number(row.reward_item_id)) : db.prepare('SELECT id, name, price_cents, image FROM menu_items WHERE id = ?').get(row.reward_item_id))
    : null;

  return {
    ...row,
    active: Number(row.active) ? 1 : 0,
    stamps_required: Math.max(2, Number(row.stamps_required) || 10),
    qualifying_item_ids: itemIds,
    reward_item_id: row.reward_item_id ? Number(row.reward_item_id) : null,
    reward_item_name: rewardItem?.name || '',
    reward_item_price_cents: rewardItem?.price_cents || 0,
    reward_item_image: rewardItem?.image || '',
    reward_value: Number(row.reward_value) || 0,
    reward_label: row.reward_label || defaultRewardLabel(row, rewardItem),
    badge_text: row.badge_text || '+1 Stamp',
  };
}

export function defaultRewardLabel(card, rewardItem = null) {
  if (card.reward_type === 'percent') return `${card.reward_value || 10}% OFF your next order`;
  if (card.reward_type === 'fixed') return `$${((Number(card.reward_value) || 0) / 100).toFixed(2)} OFF your next order`;
  if (rewardItem?.name) return `1 FREE ${rewardItem.name}`;
  return '1 FREE qualifying item';
}

export function getMenuMap() {
  const rows = db.prepare('SELECT id, name, category, price_cents, image, available FROM menu_items').all();
  return new Map(rows.map((r) => [r.id, r]));
}

export function getActiveCards() {
  const menuById = getMenuMap();
  return db.prepare('SELECT * FROM loyalty_cards WHERE active = 1 ORDER BY sort_order, id')
    .all()
    .map((r) => parseCard(r, menuById));
}

export function getAllCards() {
  const menuById = getMenuMap();
  const stats = new Map(
    db.prepare(`
      SELECT card_id, COUNT(*) AS member_count, COALESCE(SUM(stamps), 0) AS active_stamps,
             COALESCE(SUM(total_stamps_earned), 0) AS total_stamps, COALESCE(SUM(rewards_redeemed), 0) AS total_redeemed
      FROM loyalty_wallets GROUP BY card_id
    `).all().map((s) => [s.card_id, s]),
  );
  return db.prepare('SELECT * FROM loyalty_cards ORDER BY sort_order, id').all().map((r) => {
    const card = parseCard(r, menuById);
    const s = stats.get(r.id) || {};
    return {
      ...card,
      member_count: s.member_count || 0,
      active_stamps: s.active_stamps || 0,
      total_stamps: s.total_stamps || 0,
      total_redeemed: s.total_redeemed || 0,
    };
  });
}

// Checks whether a menu item (with id & category) earns a stamp on a given parsed card.
export function itemQualifies(card, item) {
  if (!card || !item) return false;
  if (card.qualifying_mode === 'any') return true;
  if (card.qualifying_mode === 'category') {
    return String(item.category || '').trim().toLowerCase() === String(card.qualifying_category || '').trim().toLowerCase();
  }
  return card.qualifying_item_ids.includes(Number(item.id));
}

// Counts how many stamps an array of order lines earns on a parsed card.
export function countQualifyingStamps(card, lines, menuById = null) {
  let count = 0;
  const map = menuById || getMenuMap();
  for (const line of lines) {
    if (line.is_loyalty_reward) continue;
    const item = line.menu_item_id
      ? map.get(Number(line.menu_item_id))
      : [...map.values()].find((m) => m.name === line.name);
    if (!item) continue;
    if (itemQualifies(card, item)) {
      count += Math.max(1, Number(line.quantity) || 1);
    }
  }
  return count;
}

// Computes the discount in cents (and optional auto-added free reward item) for redeeming a card.
export function computeRewardApplication(card, lines, subtotalCents) {
  if (!card) return { discount_cents: 0, free_line: null, label: '' };

  if (card.reward_type === 'percent') {
    const pct = Math.min(100, Math.max(1, Number(card.reward_value) || 0));
    const discount = Math.round((subtotalCents * pct) / 100);
    return { discount_cents: discount, free_line: null, label: card.reward_label };
  }

  if (card.reward_type === 'fixed') {
    const fixed = Math.min(subtotalCents, Math.max(0, Number(card.reward_value) || 0));
    return { discount_cents: fixed, free_line: null, label: card.reward_label };
  }

  // reward_type === 'free_item'
  const menuById = getMenuMap();
  if (card.reward_item_id) {
    const matching = lines.find((l) => Number(l.menu_item_id) === Number(card.reward_item_id) && l.unit_price_cents > 0);
    if (matching) {
      return { discount_cents: matching.unit_price_cents, free_line: null, label: card.reward_label };
    }
    const rewardItem = menuById.get(Number(card.reward_item_id));
    if (rewardItem) {
      return {
        discount_cents: 0,
        free_line: {
          menu_item_id: rewardItem.id,
          name: `${rewardItem.name} (Loyalty Reward)`,
          unit_price_cents: 0,
          quantity: 1,
          details: { Reward: card.title },
          is_loyalty_reward: true,
        },
        label: card.reward_label,
      };
    }
  }

  // Fallback: free cheapest qualifying item in the cart (or cheapest item if 'any').
  const qualifyingPrices = lines
    .filter((l) => {
      if (l.unit_price_cents <= 0) return false;
      const item = l.menu_item_id ? menuById.get(Number(l.menu_item_id)) : null;
      return item ? itemQualifies(card, item) : card.qualifying_mode === 'any';
    })
    .map((l) => l.unit_price_cents);

  if (qualifyingPrices.length) {
    return { discount_cents: Math.min(...qualifyingPrices), free_line: null, label: card.reward_label };
  }

  // If cart has items but none match, fall back to cheapest item so redemption is never wasted.
  const anyPrices = lines.filter((l) => l.unit_price_cents > 0).map((l) => l.unit_price_cents);
  return {
    discount_cents: anyPrices.length ? Math.min(...anyPrices) : 0,
    free_line: null,
    label: card.reward_label,
  };
}

export function getCustomerWallet(rawPhone) {
  const phone = normalizePhone(rawPhone);
  const cards = getActiveCards();
  if (!phone) {
    return {
      phone: '',
      cards: cards.map((c) => ({
        ...c,
        stamps: 0,
        total_stamps_earned: 0,
        rewards_redeemed: 0,
        can_redeem: false,
      })),
      events: [],
    };
  }

  const wallets = new Map(
    db.prepare('SELECT * FROM loyalty_wallets WHERE customer_phone = ?').all(phone).map((w) => [w.card_id, w]),
  );
  const events = db.prepare(`
    SELECT e.id, e.card_id, c.title AS card_title, e.delta, e.reason, e.note, e.created_at
    FROM loyalty_events e
    LEFT JOIN loyalty_cards c ON c.id = e.card_id
    WHERE e.customer_phone = ?
    ORDER BY e.created_at DESC, e.id DESC
    LIMIT 15
  `).all(phone);

  return {
    phone,
    cards: cards.map((c) => {
      const w = wallets.get(c.id);
      const stamps = w ? w.stamps : 0;
      return {
        ...c,
        stamps,
        total_stamps_earned: w ? w.total_stamps_earned : 0,
        rewards_redeemed: w ? w.rewards_redeemed : 0,
        can_redeem: stamps >= c.stamps_required,
      };
    }),
    events,
  };
}

// Upserts a wallet and logs an event. Must be called inside a transaction or standalone.
function applyDelta({ cardId, phone, customerName = '', delta, reason, note = '', orderId = null, isRedeem = false }) {
  const existing = db.prepare('SELECT * FROM loyalty_wallets WHERE card_id = ? AND customer_phone = ?').get(cardId, phone);
  const prevStamps = existing ? existing.stamps : 0;
  const nextStamps = Math.max(0, prevStamps + delta);
  const earnedInc = delta > 0 ? delta : 0;
  const redeemInc = isRedeem ? 1 : 0;
  const nameToSave = customerName || existing?.customer_name || '';

  if (existing) {
    db.prepare(`
      UPDATE loyalty_wallets
      SET stamps = ?,
          total_stamps_earned = total_stamps_earned + ?,
          rewards_redeemed = rewards_redeemed + ?,
          customer_name = ?,
          updated_at = datetime('now')
      WHERE id = ?
    `).run(nextStamps, earnedInc, redeemInc, nameToSave, existing.id);
  } else {
    db.prepare(`
      INSERT INTO loyalty_wallets (card_id, customer_phone, customer_name, stamps, total_stamps_earned, rewards_redeemed)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(cardId, phone, nameToSave, nextStamps, earnedInc, redeemInc);
  }

  db.prepare(`
    INSERT INTO loyalty_events (card_id, customer_phone, order_id, delta, reason, note)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(cardId, phone, orderId, delta, reason, note);

  return nextStamps;
}

// Called inside saveOrder transaction when a customer redeems a completed loyalty card.
export function redeemCardInTransaction({ cardId, rawPhone, customerName, orderId, orderCode }) {
  const phone = normalizePhone(rawPhone);
  if (!phone) throw bad('Please enter a valid phone number to redeem your loyalty card.');

  const row = db.prepare('SELECT * FROM loyalty_cards WHERE id = ? AND active = 1').get(cardId);
  if (!row) throw bad('That loyalty card is no longer active.');
  const card = parseCard(row);

  const wallet = db.prepare('SELECT * FROM loyalty_wallets WHERE card_id = ? AND customer_phone = ?').get(card.id, phone);
  if (!wallet || wallet.stamps < card.stamps_required) {
    throw bad(`You need ${card.stamps_required} stamps on "${card.title}" to redeem this reward (currently ${wallet?.stamps || 0}).`);
  }

  const remaining = applyDelta({
    cardId: card.id,
    phone,
    customerName,
    delta: -card.stamps_required,
    reason: 'order_redeemed',
    note: `Redeemed on order ${orderCode}`,
    orderId,
    isRedeem: true,
  });

  return { card, remaining_stamps: remaining };
}

// Automatically awards stamps once when admin moves a menu order to confirmed or completed.
export function awardStampsForOrder(orderId) {
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
  if (!order || order.type !== 'menu' || order.loyalty_stamps_awarded > 0) {
    return { awarded: 0, details: [] };
  }

  const phone = normalizePhone(order.customer_phone);
  if (!phone) return { awarded: 0, details: [] };

  const activeCards = getActiveCards();
  if (!activeCards.length) return { awarded: 0, details: [] };

  const items = db.prepare('SELECT name, unit_price_cents, quantity, details, menu_item_id FROM order_items WHERE order_id = ?').all(orderId);
  const menuById = getMenuMap();
  const lines = items.map((it) => {
    let details = {};
    try { details = JSON.parse(it.details || '{}'); } catch { details = {}; }
    return {
      ...it,
      is_loyalty_reward: Boolean(details.Reward) || it.unit_price_cents === 0,
    };
  });

  return transaction(() => {
    // Re-check inside transaction for idempotency.
    const fresh = db.prepare('SELECT loyalty_stamps_awarded FROM orders WHERE id = ?').get(orderId);
    if (!fresh || fresh.loyalty_stamps_awarded > 0) return { awarded: 0, details: [] };

    let totalAwarded = 0;
    const details = [];
    for (const card of activeCards) {
      const earned = countQualifyingStamps(card, lines, menuById);
      if (earned <= 0) continue;
      const newBalance = applyDelta({
        cardId: card.id,
        phone,
        customerName: order.customer_name,
        delta: earned,
        reason: 'order_confirmed',
        note: `Order ${order.code}`,
        orderId,
      });
      totalAwarded += earned;
      details.push({ card_id: card.id, card_title: card.title, earned, stamps: newBalance, stamps_required: card.stamps_required });
    }

    if (totalAwarded > 0) {
      db.prepare('UPDATE orders SET loyalty_stamps_awarded = ? WHERE id = ?').run(totalAwarded, orderId);
    }

    return { awarded: totalAwarded, details };
  });
}

// Manual admin stamping / redeeming for walk-in customers.
export function adminStampCustomer({ cardId, rawPhone, customerName = '', action = 'stamp', delta = 1, note = '' }) {
  const phone = normalizePhone(rawPhone);
  if (!phone) throw bad('Please enter a valid customer phone number.');

  const row = db.prepare('SELECT * FROM loyalty_cards WHERE id = ?').get(cardId);
  if (!row) throw new HttpError(404, 'Loyalty card not found.');
  const card = parseCard(row);

  return transaction(() => {
    const existing = db.prepare('SELECT * FROM loyalty_wallets WHERE card_id = ? AND customer_phone = ?').get(card.id, phone);
    if (action === 'redeem') {
      if (!existing || existing.stamps < card.stamps_required) {
        throw bad(`Customer has ${existing?.stamps || 0}/${card.stamps_required} stamps — not enough to redeem yet.`);
      }
      const stamps = applyDelta({
        cardId: card.id,
        phone,
        customerName: customerName || existing.customer_name,
        delta: -card.stamps_required,
        reason: 'admin_redeem',
        note: note || 'Walk-in reward redeemed',
        isRedeem: true,
      });
      return { card, phone, stamps, redeemed: true };
    }

    const change = Number(delta);
    if (!Number.isInteger(change) || change === 0 || Math.abs(change) > 50) {
      throw bad('Stamp adjustment must be a non-zero whole number between -50 and 50.');
    }
    const stamps = applyDelta({
      cardId: card.id,
      phone,
      customerName,
      delta: change,
      reason: change > 0 ? 'admin_stamp' : 'admin_adjust',
      note: note || (change > 0 ? 'Walk-in stamp' : 'Manual adjustment'),
    });
    return { card, phone, stamps, redeemed: false };
  });
}
