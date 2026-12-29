/*
   Pengendali Floating Chat Drawer "Ask JakSafe" (Ask Maps + Apple Fluid UI).
   Mendukung:
   - Interruptible spring open/close anchored to the bottom-right FAB
   - Full-drawer view swap: Chat <-> Your chat history (grouped Today / Yesterday / Older)
   - Starter Prompt Cards saat chat kosong
   - SSE Streaming (status -> citations -> map actions -> delta teks -> followups -> done)
   - Auto-execute Map Actions + Action Chips yang bisa diklik ulang
   - Collapsible RAG Citations disclosure + Dynamic Follow-up Suggestion Chips
   - Guest persistence (sessionStorage) & Member persistence (/api/chat/sessions)
*/

import { $ } from '../../utils/dom.js';
import { escapeHtml } from '../../utils/format.js';
import { animateSpring } from '../../utils/spring.js';
import { getState, subscribe } from '../../state/appState.js';
import {
  ambilStarterChat,
  streamAskJakSafe,
  daftarSesiChat,
  ambilSesiChat,
  hapusSesiChat,
} from '../../api/chatApi.js';
import { executeMapAction } from '../../map/mapActionExecutor.js';
import { toast } from '../toast.js';

const GUEST_STORAGE_KEY = 'jaksafe_ask_guest_history_v1';

const FALLBACK_STARTERS = [
  { id: 's1', title: 'What can Ask JakSafe help me with today?', prompt: 'Apa saja yang bisa dibantu oleh Ask JakSafe hari ini?', badge: 'Guide' },
  { id: 's2', title: 'Which Jakarta corridors are flood-prone?', prompt: 'Koridor mana saja di Jakarta yang rawan banjir atau genangan?', badge: 'RAG' },
  { id: 's3', title: 'Safest motorbike route Tanah Abang to Blok M', prompt: 'Carikan rute motor teraman dari Pasar Tanah Abang ke Blok M sekarang', badge: 'Map Action' },
  { id: 's4', title: 'Check live CCTV & road condition near Grogol', prompt: 'Buka CCTV terdekat di Simpang Grogol dan cek kondisi jalannya sekarang', badge: 'Live Vision' },
];

const SVG_SEND = '<svg class="askchat__send-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 7-7 7 7"/><path d="M12 19V5"/></svg>';
const SVG_STOP = '<svg class="askchat__send-icon" width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="3"/></svg>';
const SVG_TRASH = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/></svg>';
const SVG_CHEVRON = '<svg class="askchat__cite-chev" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';

let starters = FALLBACK_STARTERS;
let messages = [];
let activeSessionId = null;
let streaming = false;
let activeAbort = null;
let historyOpen = false;

// Interruptible spring state for drawer open/close
let drawerOpen = false;
let drawerProgress = 0;
let drawerAnim = null;

function formatSafeMarkdown(raw) {
  const safe = escapeHtml(String(raw || ''));
  return safe
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[S(\d+)\]/g, '<span class="askchat__cite-inline">[S$1]</span>')
    .replace(/\n/g, '<br>');
}

function formatRelativeTime(isoOrDate) {
  if (!isoOrDate) return 'Recently';
  const ts = new Date(isoOrDate).getTime();
  if (!Number.isFinite(ts)) return 'Recently';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} min${diffMin === 1 ? '' : 's'} ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} hour${diffHr === 1 ? '' : 's'} ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay === 1) return 'Yesterday';
  if (diffDay < 7) return `${diffDay} days ago`;
  try {
    return new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  } catch {
    return 'Earlier';
  }
}

function bucketSessionDate(isoOrDate) {
  const d = new Date(isoOrDate || Date.now());
  if (Number.isNaN(d.getTime())) return 'Older';
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startYesterday = startToday - 86400000;
  const t = d.getTime();
  if (t >= startToday) return 'Today';
  if (t >= startYesterday) return 'Yesterday';
  return 'Older';
}

function saveGuestMessages() {
  if (getState().masuk) return;
  try {
    const compact = messages.slice(-20).map((m) => ({
      role: m.role,
      content: m.content,
      citations: m.citations || [],
      actions: (m.actions || []).map((a) => ({
        type: a.type,
        label: a.label,
        lat: a.lat,
        lon: a.lon,
        camera: a.camera || null,
        origin: a.origin || null,
        destination: a.destination || null,
        profile: a.profile || null,
      })),
      followups: m.followups || [],
    }));
    sessionStorage.setItem(GUEST_STORAGE_KEY, JSON.stringify(compact));
  } catch {
    // ignore storage quota errors
  }
}

function loadGuestMessages() {
  try {
    const raw = sessionStorage.getItem(GUEST_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function actionIcon(type) {
  if (type === 'fly_to_location') return '📍';
  if (type === 'plan_route') return '🛣️';
  if (type === 'open_nearest_cctv') return '📹';
  return '🗺️';
}

function scrollBodyToBottom() {
  const body = $('#askChatBody');
  if (body) body.scrollTop = body.scrollHeight;
}

function renderChatBody() {
  const body = $('#askChatBody');
  if (!body) return;

  if (messages.length === 0) {
    const cardsHtml = starters
      .map(
        (s) => `
        <button type="button" class="askchat__starter" data-prompt="${escapeHtml(s.prompt)}">
          <span class="askchat__starter-title">${escapeHtml(s.title)}</span>
          ${s.badge ? `<span class="askchat__starter-badge">${escapeHtml(s.badge)}</span>` : ''}
        </button>`
      )
      .join('');

    body.innerHTML = `
      <div class="askchat__welcome">
        <p class="askchat__welcome-lead">Ask about Jakarta flood corridors, 0–100 safety scores, live CCTV snapshots, or ask me to plot a safe route directly on the map.</p>
        <div class="askchat__starters">${cardsHtml}</div>
      </div>`;
    return;
  }

  const html = messages
    .map((m, idx) => {
      const isUser = m.role === 'user';
      const statusHtml = m.status
        ? `<div class="askchat__status"><span class="askchat__pulse"></span><span>${escapeHtml(m.status)}</span></div>`
        : '';

      const hasText = Boolean(String(m.content || '').trim());
      const bubbleHtml =
        hasText || isUser
          ? `<div class="askchat__bubble">${formatSafeMarkdown(m.content)}</div>`
          : !m.status && m.streaming
            ? `<div class="askchat__status"><span class="askchat__pulse"></span><span>Preparing response...</span></div>`
            : '';

      const actionsHtml = !isUser && Array.isArray(m.actions) && m.actions.length > 0
        ? `<div class="askchat__chips askchat__chips--actions">
            ${m.actions
              .map(
                (a, aIdx) => `
                <button type="button" class="askchat__chip askchat__chip--action" data-msg-idx="${idx}" data-action-idx="${aIdx}">
                  <span aria-hidden="true">${actionIcon(a.type)}</span>
                  <span>${escapeHtml(a.label || a.type)}</span>
                </button>`
              )
              .join('')}
          </div>`
        : '';

      const citesHtml = !isUser && Array.isArray(m.citations) && m.citations.length > 0
        ? `<details class="askchat__cites-details">
            <summary class="askchat__cites-toggle">
              <span>${m.citations.length} source${m.citations.length === 1 ? '' : 's'}</span>
              ${SVG_CHEVRON}
            </summary>
            <div class="askchat__cites-list">
              ${m.citations
                .map(
                  (c, cIdx) =>
                    `<span class="askchat__cite" title="${escapeHtml(c.sourceType || 'knowledge')}"><span class="askchat__cite-num">S${c.index || cIdx + 1}</span> ${escapeHtml(c.title)}</span>`
                )
                .join('')}
            </div>
          </details>`
        : '';

      const followupsHtml = !isUser && idx === messages.length - 1 && !streaming && Array.isArray(m.followups) && m.followups.length > 0
        ? `<div class="askchat__chips askchat__chips--followups">
            ${m.followups
              .map(
                (f) => `
                <button type="button" class="askchat__chip askchat__chip--followup" data-prompt="${escapeHtml(f.prompt)}">
                  ${escapeHtml(f.label)}
                </button>`
              )
              .join('')}
          </div>`
        : '';

      return `
        <div class="askchat__msg askchat__msg--${isUser ? 'user' : 'assistant'}">
          ${statusHtml}
          ${bubbleHtml}
          ${actionsHtml}
          ${citesHtml}
          ${followupsHtml}
        </div>`;
    })
    .join('');

  body.innerHTML = html;
  scrollBodyToBottom();
}

function updateInputState() {
  const input = $('#askChatInput');
  const btnSend = $('#btnAskChatSend');
  if (!btnSend) return;
  if (input) input.disabled = streaming;

  const hasValue = Boolean(input?.value?.trim());
  if (streaming) {
    btnSend.disabled = false;
    btnSend.dataset.mode = 'stop';
    btnSend.setAttribute('aria-label', 'Stop generating');
    btnSend.title = 'Stop generating';
    btnSend.innerHTML = SVG_STOP;
  } else {
    btnSend.disabled = !hasValue;
    btnSend.dataset.mode = 'send';
    btnSend.setAttribute('aria-label', 'Send message');
    btnSend.title = 'Send message';
    btnSend.innerHTML = SVG_SEND;
  }
}

async function sendPrompt(promptText) {
  const clean = String(promptText || '').trim();
  if (!clean || streaming) return;

  if (historyOpen) setHistoryView(false);

  const historyPayload = messages
    .filter((m) => m.content)
    .slice(-8)
    .map((m) => ({ role: m.role, content: m.content }));

  messages.push({ role: 'user', content: clean });
  const assistantMsg = {
    role: 'assistant',
    content: '',
    status: 'Thinking...',
    citations: [],
    actions: [],
    followups: [],
    streaming: true,
  };
  messages.push(assistantMsg);

  streaming = true;
  const input = $('#askChatInput');
  if (input) input.value = '';
  updateInputState();
  renderChatBody();

  activeAbort = new AbortController();

  try {
    await streamAskJakSafe({
      message: clean,
      history: historyPayload,
      sessionId: activeSessionId,
      signal: activeAbort.signal,
      onEvent: (event, data) => {
        if (event === 'status') {
          assistantMsg.status = data?.text || 'Thinking...';
          renderChatBody();
        } else if (event === 'citations') {
          assistantMsg.citations = Array.isArray(data?.citations) ? data.citations : [];
          renderChatBody();
        } else if (event === 'action') {
          assistantMsg.actions.push(data);
          renderChatBody();
          // Auto-execute Map Action immediately on CesiumJS + sidebar
          executeMapAction(data).catch((err) => console.warn('[askChat] action exec failed:', err));
        } else if (event === 'delta') {
          assistantMsg.status = '';
          assistantMsg.content += String(data?.text || '');
          renderChatBody();
        } else if (event === 'followups') {
          assistantMsg.followups = Array.isArray(data?.followups) ? data.followups : [];
        } else if (event === 'done') {
          assistantMsg.status = '';
          assistantMsg.streaming = false;
          if (data?.sessionId) activeSessionId = data.sessionId;
        } else if (event === 'error') {
          assistantMsg.status = '';
          assistantMsg.streaming = false;
          assistantMsg.content = assistantMsg.content || (data?.error || 'Gagal memproses pesan.');
        }
      },
    });
  } catch (err) {
    if (err.name !== 'AbortError') {
      assistantMsg.status = '';
      assistantMsg.streaming = false;
      assistantMsg.content = `Maaf, terjadi gangguan saat menghubungi Ask JakSafe: ${err.message}`;
    } else if (!assistantMsg.content) {
      assistantMsg.content = 'Generation stopped.';
    }
  } finally {
    assistantMsg.status = '';
    assistantMsg.streaming = false;
    streaming = false;
    activeAbort = null;
    saveGuestMessages();
    updateInputState();
    renderChatBody();
  }
}

function setHistoryView(open) {
  const drawer = $('#askChatDrawer');
  const brand = $('#askChatBrand');
  const histHead = $('#askChatHistHead');
  const body = $('#askChatBody');
  const histPanel = $('#askChatHistory');
  const form = $('#askChatForm');
  const btnHist = $('#btnAskChatHistory');

  historyOpen = Boolean(open);
  if (drawer) drawer.dataset.view = historyOpen ? 'history' : 'chat';
  if (brand) brand.hidden = historyOpen;
  if (histHead) histHead.hidden = !historyOpen;
  if (body) body.hidden = historyOpen;
  if (histPanel) histPanel.hidden = !historyOpen;
  if (form) form.hidden = historyOpen;
  if (btnHist) btnHist.setAttribute('aria-pressed', String(historyOpen));

  if (historyOpen) {
    renderHistoryPanel();
  } else {
    renderChatBody();
    $('#askChatInput')?.focus();
  }
}

async function renderHistoryPanel() {
  const panel = $('#askChatHistory');
  const countEl = $('#askChatHistCount');
  if (!panel || !historyOpen) return;

  if (!getState().masuk) {
    if (countEl) countEl.textContent = 'Guest session';
    panel.innerHTML = `
      <div class="askchat__hist-empty-card">
        <p class="askchat__hist-empty-title">Sign in to sync chat history</p>
        <p class="askchat__hist-empty-desc">Guest chats stay only in this browser tab. Sign in as a Member to save, browse, and resume your Ask JakSafe conversations anytime.</p>
      </div>`;
    return;
  }

  panel.innerHTML = `
    <div class="askchat__hist-loading">
      <div class="askchat__hist-skel"></div>
      <div class="askchat__hist-skel"></div>
      <div class="askchat__hist-skel"></div>
    </div>`;

  try {
    const res = await daftarSesiChat();
    const list = Array.isArray(res?.sessions) ? res.sessions : [];
    if (countEl) {
      countEl.textContent =
        list.length === 0
          ? 'No saved chats'
          : `${list.length} saved conversation${list.length === 1 ? '' : 's'}`;
    }

    if (list.length === 0) {
      panel.innerHTML = `
        <div class="askchat__hist-empty-card">
          <p class="askchat__hist-empty-title">No chat history yet</p>
          <p class="askchat__hist-empty-desc">Start a conversation about routes, flood corridors, or CCTV to see it saved here.</p>
        </div>`;
      return;
    }

    const groups = { Today: [], Yesterday: [], Older: [] };
    for (const s of list) {
      const bucket = bucketSessionDate(s.updatedAt || s.createdAt);
      groups[bucket].push(s);
    }

    const sectionsHtml = ['Today', 'Yesterday', 'Older']
      .filter((label) => groups[label].length > 0)
      .map((label) => {
        const cards = groups[label]
          .map((s) => {
            const isActive = s.sessionId === activeSessionId;
            const rel = formatRelativeTime(s.updatedAt || s.createdAt);
            const msgs = Number(s.messageCount) || 0;
            const metaText = msgs > 0 ? `${rel} · ${msgs} msg${msgs === 1 ? '' : 's'}` : rel;
            return `
              <div class="askchat__hist-card" data-active="${isActive ? '1' : '0'}">
                <button type="button" class="askchat__hist-load" data-session-id="${escapeHtml(s.sessionId)}">
                  <span class="askchat__hist-title">${escapeHtml(s.title || 'Untitled chat')}</span>
                  <span class="askchat__hist-meta">${escapeHtml(metaText)}</span>
                </button>
                <button type="button" class="askchat__hist-del" data-delete-id="${escapeHtml(s.sessionId)}" title="Delete chat" aria-label="Delete chat ${escapeHtml(s.title || '')}">
                  ${SVG_TRASH}
                </button>
              </div>`;
          })
          .join('');
        return `
          <section class="askchat__hist-group">
            <h4 class="askchat__hist-group-label">${label}</h4>
            <div class="askchat__hist-list">${cards}</div>
          </section>`;
      })
      .join('');

    panel.innerHTML = sectionsHtml;
  } catch {
    if (countEl) countEl.textContent = 'Saved conversations';
    panel.innerHTML = `
      <div class="askchat__hist-empty-card">
        <p class="askchat__hist-empty-title">Unable to load history</p>
        <p class="askchat__hist-empty-desc">Please check your connection and try again.</p>
      </div>`;
  }
}

function applyDrawerFrame(drawer, p) {
  const clamped = Math.max(0, Math.min(1, p));
  const translateY = (1 - clamped) * 18;
  const scale = 0.92 + clamped * 0.08;
  drawer.style.opacity = clamped.toFixed(3);
  drawer.style.transform = `translate3d(0, ${translateY.toFixed(2)}px, 0) scale(${scale.toFixed(4)})`;
}

function toggleDrawer(forceOpen) {
  const drawer = $('#askChatDrawer');
  const fab = $('#btnAskJakSafeFab');
  if (!drawer || !fab) return;

  const shouldOpen = typeof forceOpen === 'boolean' ? forceOpen : !drawerOpen;
  if (shouldOpen === drawerOpen && !drawerAnim) return;

  let startVal = drawerProgress;
  let startVel = 0;
  if (drawerAnim) {
    const st = drawerAnim.stop();
    startVal = st.value;
    startVel = st.velocity;
    drawerAnim = null;
  }

  drawerOpen = shouldOpen;
  fab.setAttribute('aria-expanded', String(shouldOpen));

  if (shouldOpen) {
    drawer.hidden = false;
    if (!historyOpen) renderChatBody();
    updateInputState();
    applyDrawerFrame(drawer, startVal);
  }

  drawerAnim = animateSpring({
    from: startVal,
    to: shouldOpen ? 1 : 0,
    velocity: startVel,
    damping: 1.0,
    response: 0.28,
    precision: 0.004,
    onUpdate: (val) => {
      drawerProgress = val;
      applyDrawerFrame(drawer, val);
    },
    onComplete: () => {
      drawerAnim = null;
      drawerProgress = shouldOpen ? 1 : 0;
      if (shouldOpen) {
        drawer.style.transform = '';
        drawer.style.opacity = '';
        if (!historyOpen) $('#askChatInput')?.focus();
      } else {
        drawer.hidden = true;
        drawer.style.transform = '';
        drawer.style.opacity = '';
      }
    },
  });
}

export function pasangPengendaliChat() {
  const fab = $('#btnAskJakSafeFab');
  const drawer = $('#askChatDrawer');
  const btnClose = $('#btnAskChatClose');
  const btnNew = $('#btnAskChatNew');
  const btnHist = $('#btnAskChatHistory');
  const btnBack = $('#btnAskChatBack');
  const form = $('#askChatForm');
  const input = $('#askChatInput');
  const btnSend = $('#btnAskChatSend');
  const body = $('#askChatBody');
  const histPanel = $('#askChatHistory');

  if (!fab || !drawer) return;

  if (!getState().masuk) {
    messages = loadGuestMessages();
  }

  // Load curated starter cards from backend (silent fallback to defaults)
  ambilStarterChat()
    .then((res) => {
      if (Array.isArray(res?.starters) && res.starters.length > 0) {
        starters = res.starters;
        if (drawerOpen && !historyOpen && messages.length === 0) renderChatBody();
      }
    })
    .catch(() => {});

  fab.addEventListener('click', () => toggleDrawer());
  btnClose?.addEventListener('click', () => toggleDrawer(false));
  btnBack?.addEventListener('click', () => setHistoryView(false));

  btnNew?.addEventListener('click', () => {
    if (activeAbort) activeAbort.abort();
    activeSessionId = null;
    messages = [];
    saveGuestMessages();
    setHistoryView(false);
  });

  btnHist?.addEventListener('click', () => {
    setHistoryView(!historyOpen);
  });

  input?.addEventListener('input', () => updateInputState());

  btnSend?.addEventListener('click', (e) => {
    if (streaming && activeAbort) {
      e.preventDefault();
      activeAbort.abort();
    }
  });

  form?.addEventListener('submit', (e) => {
    e.preventDefault();
    if (streaming) return;
    sendPrompt(input?.value || '');
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && drawerOpen) {
      if (historyOpen) {
        setHistoryView(false);
      } else {
        toggleDrawer(false);
      }
    }
  });

  body?.addEventListener('click', (e) => {
    const starterBtn = e.target.closest('[data-prompt]');
    if (starterBtn) {
      sendPrompt(starterBtn.dataset.prompt);
      return;
    }

    const actionBtn = e.target.closest('[data-action-idx]');
    if (actionBtn) {
      const mIdx = Number(actionBtn.dataset.msgIdx);
      const aIdx = Number(actionBtn.dataset.actionIdx);
      const act = messages[mIdx]?.actions?.[aIdx];
      if (act) executeMapAction(act);
    }
  });

  histPanel?.addEventListener('click', async (e) => {
    const delBtn = e.target.closest('[data-delete-id]');
    if (delBtn) {
      e.stopPropagation();
      const sid = delBtn.dataset.deleteId;
      try {
        await hapusSesiChat(sid);
        if (activeSessionId === sid) {
          activeSessionId = null;
          messages = [];
        }
        renderHistoryPanel();
      } catch {
        toast('Failed to delete chat session.');
      }
      return;
    }

    const loadBtn = e.target.closest('[data-session-id]');
    if (loadBtn) {
      try {
        const res = await ambilSesiChat(loadBtn.dataset.sessionId);
        if (res?.session) {
          activeSessionId = res.session.sessionId;
          messages = res.session.messages || [];
          setHistoryView(false);
        }
      } catch {
        toast('Failed to open chat session.');
      }
    }
  });

  // Sync guest vs member badge on auth state change
  subscribe((st) => {
    const modeBadge = $('#askChatModeBadge');
    if (modeBadge) {
      modeBadge.textContent = st.masuk ? 'Member · Synced' : 'Guest · Local';
    }
  });

  updateInputState();
}
