// Admin Loyalty Stamp Cards manager & Walk-in Stamp Desk.
import { $, $$, esc, cents, formError, toast, busy, adminApi, errorBlock, emptyCard } from './core.js';

let cards = [];
let menuItems = [];
let members = [];
let editingCardId = null;

export async function load() {
  try {
    const [loadedCards, loadedMenu, loadedMembers] = await Promise.all([
      adminApi('/loyalty/cards'),
      adminApi('/menu-items'),
      adminApi('/loyalty/members'),
    ]);
    cards = loadedCards;
    menuItems = loadedMenu;
    members = loadedMembers;
  } catch (err) {
    $('#loyalty-cards-list').innerHTML = errorBlock(err);
    return;
  }

  renderCards();
  populateWalkinControls();
  renderMembers();
}

function qualifyingSummary(card) {
  if (card.qualifying_mode === 'any') return 'Any menu item';
  if (card.qualifying_mode === 'category') return `Category: ${card.qualifying_category}`;
  const names = (card.qualifying_item_ids || [])
    .map((id) => menuItems.find((m) => m.id === id)?.name)
    .filter(Boolean);
  if (!names.length) return 'Selected products';
  return names.length <= 3 ? names.join(', ') : `${names.slice(0, 3).join(', ')} +${names.length - 3} more`;
}

function renderStampDotsPreview(total, filled = 3) {
  const n = Math.min(20, Math.max(2, Number(total) || 10));
  return Array.from({ length: n }, (_, i) => {
    const num = i + 1;
    const isFilled = i < filled;
    return `<span class="admin-stamp-dot ${isFilled ? 'is-filled' : ''}">${isFilled ? '✓' : num}</span>`;
  }).join('');
}

function renderCards() {
  const list = $('#loyalty-cards-list');
  if (!cards.length) {
    list.innerHTML = emptyCard('', 'No loyalty stamp cards yet. Create one to reward repeat customers without discount codes.',
      '<button type="button" class="btn btn-gold btn-sm" data-new-loyalty-card>+ New loyalty card</button>');
    return;
  }

  list.innerHTML = `<div class="loyalty-admin-grid">${cards.map((c) => `
    <article class="card loyalty-admin-card ${c.active ? '' : 'is-hidden'}">
      <div class="loyalty-mini-card">
        <div class="loyalty-mini-top">
          <span class="loyalty-mini-brand"><strong>LOYALTY</strong>CARD</span>
          <span class="pill ${c.active ? 'pill-live' : 'pill-muted'}">${c.active ? 'Active' : 'Draft'}</span>
        </div>
        <div class="loyalty-mini-stamps">${renderStampDotsPreview(c.stamps_required, Math.min(3, c.stamps_required))}</div>
        <div class="loyalty-mini-foot">Collect ${c.stamps_required} stamps → <strong>${esc(c.reward_label)}</strong></div>
      </div>

      <div class="loyalty-admin-meta">
        <h3>${esc(c.title)}</h3>
        ${c.subtitle ? `<p class="muted small">${esc(c.subtitle)}</p>` : ''}
        <dl class="loyalty-kv">
          <div><dt>Earns stamp on</dt><dd>${esc(qualifyingSummary(c))}</dd></div>
          <div><dt>Badge</dt><dd><span class="pill">${esc(c.badge_text)}</span></dd></div>
          <div><dt>Members</dt><dd>${c.member_count || 0} customers · ${c.total_redeemed || 0} redeemed</dd></div>
        </dl>
        <div class="row-actions">
          <button type="button" class="btn btn-outline btn-sm" data-edit-card="${c.id}">Edit card</button>
          <button type="button" class="btn btn-ghost btn-sm danger-text" data-delete-card="${c.id}">Delete</button>
        </div>
      </div>
    </article>
  `).join('')}</div>`;
}

function populateWalkinControls() {
  const wsSelect = $('#ws-card');
  const filterSelect = $('#loyalty-member-card-filter');
  const prevFilter = filterSelect.value;

  const activeCards = cards.filter((c) => c.active);
  const options = (activeCards.length ? activeCards : cards)
    .map((c) => `<option value="${c.id}">${esc(c.title)} (${c.stamps_required} stamps)</option>`)
    .join('');

  wsSelect.innerHTML = options || '<option value="">Create a loyalty card first</option>';
  $('#ws-submit').disabled = !cards.length;
  $('#ws-redeem').disabled = !cards.length;

  filterSelect.innerHTML = `<option value="">All cards</option>${cards.map((c) => `<option value="${c.id}">${esc(c.title)}</option>`).join('')}`;
  if (prevFilter) filterSelect.value = prevFilter;
}

function renderMembers() {
  const q = ($('#loyalty-member-search')?.value || '').trim().toLowerCase();
  const cardFilter = $('#loyalty-member-card-filter')?.value || '';

  const filtered = members.filter((m) => {
    if (cardFilter && String(m.card_id) !== String(cardFilter)) return false;
    if (!q) return true;
    return String(m.customer_phone).toLowerCase().includes(q)
      || String(m.customer_name || '').toLowerCase().includes(q)
      || String(m.card_title || '').toLowerCase().includes(q);
  });

  const el = $('#loyalty-members-list');
  if (!filtered.length) {
    el.innerHTML = emptyCard('', q ? 'No matching customer wallets found.' : 'No customer stamps yet. Stamps appear automatically when orders are confirmed or when you stamp a walk-in above.');
    return;
  }

  el.innerHTML = `<div class="loyalty-members-list">${filtered.map((m) => {
    const pct = Math.min(100, Math.round((m.stamps / Math.max(1, m.stamps_required)) * 100));
    return `
      <div class="card loyalty-member-row ${m.can_redeem ? 'is-ready' : ''}">
        <div class="loyalty-member-info">
          <div class="loyalty-member-head">
            <strong>${esc(m.customer_name || 'Guest Customer')}</strong>
            <span class="loyalty-member-phone">${esc(m.customer_phone)}</span>
            ${m.can_redeem ? '<span class="pill pill-gold">Reward Ready</span>' : ''}
          </div>
          <div class="muted small">${esc(m.card_title)} · ${m.total_stamps_earned || 0} lifetime stamps · ${m.rewards_redeemed || 0} redeemed</div>
          <div class="loyalty-progress-wrap">
            <div class="loyalty-progress-bar"><span style="width:${pct}%"></span></div>
            <span class="loyalty-progress-text"><strong>${m.stamps}</strong> / ${m.stamps_required}</span>
          </div>
        </div>
        <div class="loyalty-member-actions">
          <button type="button" class="btn btn-gold btn-sm" data-quick-stamp="1" data-card-id="${m.card_id}" data-phone="${esc(m.customer_phone)}" data-name="${esc(m.customer_name || '')}">+1 Stamp</button>
          <button type="button" class="btn btn-ghost btn-sm" data-quick-stamp="-1" data-card-id="${m.card_id}" data-phone="${esc(m.customer_phone)}" data-name="${esc(m.customer_name || '')}" ${m.stamps <= 0 ? 'disabled' : ''}>-1</button>
          <button type="button" class="btn btn-outline btn-sm" data-quick-redeem data-card-id="${m.card_id}" data-phone="${esc(m.customer_phone)}" data-name="${esc(m.customer_name || '')}" ${m.can_redeem ? '' : 'disabled'}>Redeem</button>
        </div>
      </div>
    `;
  }).join('')}</div>`;
}

// ---------- Card Editor Dialog ----------

function populateDialogOptions(selectedIds = [], selectedCategory = '', selectedRewardItemId = '') {
  const categories = [...new Set(menuItems.map((m) => m.category).filter(Boolean))];
  $('#lc-category').innerHTML = categories.map((cat) => `<option value="${esc(cat)}">${esc(cat)}</option>`).join('');
  if (selectedCategory) $('#lc-category').value = selectedCategory;

  $('#lc-reward-item').innerHTML = `<option value="">Cheapest qualifying item in cart</option>${menuItems
    .map((m) => `<option value="${m.id}">${esc(m.name)} ($${cents(m.price_cents)})</option>`)
    .join('')}`;
  $('#lc-reward-item').value = selectedRewardItemId ? String(selectedRewardItemId) : '';

  const selectedSet = new Set(selectedIds.map(Number));
  $('#lc-items-picker').innerHTML = menuItems.length
    ? menuItems.map((m) => `
      <label class="loyalty-pick-chip">
        <input type="checkbox" name="qualifying_item_ids" value="${m.id}" ${selectedSet.has(m.id) ? 'checked' : ''}>
        <span>${esc(m.name)} <small class="muted">(${esc(m.category)})</small></span>
      </label>`).join('')
    : '<p class="muted small">Add menu items first in the Menu tab.</p>';
}

function syncDialogFields() {
  const mode = $('#lc-mode').value;
  $('#lc-items-wrap').hidden = mode !== 'items';
  $('#lc-category-wrap').hidden = mode !== 'category';

  const rtype = $('#lc-reward-type').value;
  $('#lc-reward-item-wrap').hidden = rtype !== 'free_item';
  $('#lc-reward-value-wrap').hidden = rtype === 'free_item';
  const valInput = $('#lc-reward-value');
  if (rtype === 'percent') {
    $('#lc-reward-value-label').textContent = 'Discount percentage (%)';
    valInput.max = '100';
    valInput.step = '1';
    valInput.placeholder = 'e.g. 20';
    valInput.required = true;
  } else if (rtype === 'fixed') {
    $('#lc-reward-value-label').textContent = 'Discount amount ($)';
    valInput.removeAttribute('max');
    valInput.step = '0.01';
    valInput.placeholder = 'e.g. 5.00';
    valInput.required = true;
  } else {
    valInput.required = false;
  }

  updateLivePreview();
}

function updateLivePreview() {
  const title = $('#lc-title').value.trim() || 'SAVORY Loyalty Card';
  const stamps = Math.min(20, Math.max(2, Number($('#lc-stamps').value) || 10));
  const rtype = $('#lc-reward-type').value;
  let rewardText = $('#lc-reward-label').value.trim();
  if (!rewardText) {
    if (rtype === 'percent') rewardText = `${$('#lc-reward-value').value || 20}% OFF your next order`;
    else if (rtype === 'fixed') rewardText = `$${$('#lc-reward-value').value || '5.00'} OFF your next order`;
    else {
      const sel = $('#lc-reward-item');
      const optText = sel.selectedOptions[0]?.textContent || '';
      rewardText = sel.value ? `1 FREE ${optText.replace(/\s*\(\$[\d.]+\)$/, '')}` : '1 FREE qualifying item';
    }
  }
  $('#loyalty-card-live-preview').innerHTML = `
    <div class="loyalty-mini-card is-preview">
      <div class="loyalty-mini-top">
        <span class="loyalty-mini-brand"><strong>LOYALTY</strong>CARD</span>
        <span class="loyalty-mini-title">${esc(title)}</span>
      </div>
      <div class="loyalty-mini-stamps">${renderStampDotsPreview(stamps, Math.min(4, stamps))}</div>
      <div class="loyalty-mini-foot">COLLECT ALL ${stamps} STAMPS · and receive <strong>${esc(rewardText)}</strong></div>
    </div>
  `;
}

function openCardDialog(card = null) {
  editingCardId = card ? card.id : null;
  const form = $('#loyalty-card-form');
  form.reset();
  formError(form, '');
  $('#loyalty-dialog-title').textContent = card ? 'Edit loyalty card' : 'New loyalty card';

  populateDialogOptions(
    card?.qualifying_item_ids || [],
    card?.qualifying_category || '',
    card?.reward_item_id || '',
  );

  $('#lc-title').value = card?.title || '';
  $('#lc-subtitle').value = card?.subtitle || '';
  $('#lc-stamps').value = card?.stamps_required ?? 10;
  $('#lc-mode').value = card?.qualifying_mode || 'items';
  $('#lc-badge').value = card?.badge_text || '+1 Stamp';
  $('#lc-reward-type').value = card?.reward_type || 'free_item';
  $('#lc-reward-value').value = card
    ? (card.reward_type === 'fixed' ? cents(card.reward_value) : (card.reward_value || ''))
    : '';
  $('#lc-reward-label').value = card?.reward_label || '';
  $('#lc-sort').value = card?.sort_order ?? 0;
  $('#lc-active').checked = card ? Boolean(card.active) : true;

  syncDialogFields();
  $('#loyalty-card-dialog').showModal();
  $('#lc-title').focus();
}

// ---------- Events ----------

$('#add-loyalty-card-btn')?.addEventListener('click', () => openCardDialog());
$('#lc-mode')?.addEventListener('change', syncDialogFields);
$('#lc-reward-type')?.addEventListener('change', syncDialogFields);
$('#loyalty-card-form')?.addEventListener('input', updateLivePreview);

$('#loyalty-card-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  formError(form, '');

  const checkedIds = $$('input[name="qualifying_item_ids"]:checked', form).map((el) => Number(el.value));
  const payload = {
    title: $('#lc-title').value.trim(),
    subtitle: $('#lc-subtitle').value.trim(),
    stamps_required: Number($('#lc-stamps').value),
    qualifying_mode: $('#lc-mode').value,
    qualifying_item_ids: checkedIds,
    qualifying_category: $('#lc-category').value,
    reward_type: $('#lc-reward-type').value,
    reward_item_id: $('#lc-reward-item').value || null,
    reward_value: $('#lc-reward-value').value,
    reward_label: $('#lc-reward-label').value.trim(),
    badge_text: $('#lc-badge').value.trim() || '+1 Stamp',
    sort_order: Number($('#lc-sort').value) || 0,
    active: $('#lc-active').checked,
  };

  try {
    await busy($('button[type="submit"]', form), () => adminApi(
      editingCardId ? `/loyalty/cards/${editingCardId}` : '/loyalty/cards',
      { method: editingCardId ? 'PUT' : 'POST', body: payload },
    ));
    $('#loyalty-card-dialog').close();
    toast(editingCardId ? 'Loyalty card updated.' : 'Loyalty card created.');
    load();
  } catch (err) {
    formError(form, err.message);
  }
});

$('#loyalty-cards-list')?.addEventListener('click', async (e) => {
  if (e.target.closest('[data-new-loyalty-card]')) {
    openCardDialog();
    return;
  }
  const editBtn = e.target.closest('[data-edit-card]');
  if (editBtn) {
    const card = cards.find((c) => c.id === Number(editBtn.dataset.editCard));
    if (card) openCardDialog(card);
    return;
  }
  const delBtn = e.target.closest('[data-delete-card]');
  if (delBtn) {
    const card = cards.find((c) => c.id === Number(delBtn.dataset.deleteCard));
    if (!card || !confirm(`Delete "${card.title}" and all its customer stamp progress?`)) return;
    try {
      await adminApi(`/loyalty/cards/${card.id}`, { method: 'DELETE' });
      toast('Loyalty card deleted.');
      load();
    } catch (err) {
      toast(err.message, true);
    }
  }
});

async function submitWalkin(action) {
  const errEl = $('#ws-error');
  errEl.hidden = true;
  const cardId = Number($('#ws-card').value);
  const phone = $('#ws-phone').value.trim();
  const name = $('#ws-name').value.trim();
  const delta = Number($('#ws-delta').value) || 1;
  if (!cardId || !phone) {
    errEl.textContent = 'Choose a loyalty card and enter the customer phone number.';
    errEl.hidden = false;
    return;
  }
  try {
    const btn = action === 'redeem' ? $('#ws-redeem') : $('#ws-submit');
    const res = await busy(btn, () => adminApi('/loyalty/stamp', {
      method: 'POST',
      body: { card_id: cardId, customer_phone: phone, customer_name: name, action, delta },
    }));
    toast(action === 'redeem'
      ? `Reward redeemed for ${res.phone}! Remaining stamps: ${res.stamps}.`
      : `+${delta} stamp${delta === 1 ? '' : 's'} added for ${res.phone} (${res.stamps}/${res.card.stamps_required}).`);
    $('#ws-delta').value = '1';
    load();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  }
}

$('#walkin-stamp-form')?.addEventListener('submit', (e) => {
  e.preventDefault();
  submitWalkin('stamp');
});
$('#ws-redeem')?.addEventListener('click', () => submitWalkin('redeem'));

$('#loyalty-members-list')?.addEventListener('click', async (e) => {
  const stampBtn = e.target.closest('[data-quick-stamp]');
  if (stampBtn) {
    const delta = Number(stampBtn.dataset.quickStamp);
    try {
      const res = await busy(stampBtn, () => adminApi('/loyalty/stamp', {
        method: 'POST',
        body: {
          card_id: Number(stampBtn.dataset.cardId),
          customer_phone: stampBtn.dataset.phone,
          customer_name: stampBtn.dataset.name,
          action: 'stamp',
          delta,
        },
      }));
      toast(`${delta > 0 ? `+${delta}` : delta} stamp updated (${res.stamps}/${res.card.stamps_required}).`);
      load();
    } catch (err) {
      toast(err.message, true);
    }
    return;
  }

  const redeemBtn = e.target.closest('[data-quick-redeem]');
  if (redeemBtn) {
    if (!confirm(`Redeem full loyalty reward for ${redeemBtn.dataset.phone}?`)) return;
    try {
      const res = await busy(redeemBtn, () => adminApi('/loyalty/stamp', {
        method: 'POST',
        body: {
          card_id: Number(redeemBtn.dataset.cardId),
          customer_phone: redeemBtn.dataset.phone,
          customer_name: redeemBtn.dataset.name,
          action: 'redeem',
        },
      }));
      toast(`Reward redeemed! Remaining stamps: ${res.stamps}.`);
      load();
    } catch (err) {
      toast(err.message, true);
    }
  }
});

$('#loyalty-member-search')?.addEventListener('input', renderMembers);
$('#loyalty-member-card-filter')?.addEventListener('change', renderMembers);
