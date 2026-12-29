/*
   Pengendali Floating Chat Drawer "Ask JakSafe" (mirip Ask Maps).
   Mendukung:
   - Starter Prompt Cards saat chat kosong
   - SSE Streaming (status -> citations -> map actions -> delta teks -> followups -> done)
   - Auto-execute Map Actions + Action Chips yang bisa diklik ulang
   - Dynamic Follow-up Suggestion Chips
   - Guest persistence (sessionStorage) & Member persistence (/api/chat/sessions)
*/

import { $ } from '../../utils/dom.js';
import { escapeHtml } from '../../utils/format.js';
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

let starters = FALLBACK_STARTERS;
let messages = [];
let activeSessionId = null;
let streaming = false;
let activeAbort = null;
let historyOpen = false;

function formatSafeMarkdown(raw) {
  const safe = escapeHtml(String(raw || ''));
  return safe
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[S(\d+)\]/g, '<span class="askchat__cite-inline">[S$1]</span>')
    .replace(/\n/g, '<br>');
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
        <button type="button" class="askchat__starter press" data-prompt="${escapeHtml(s.prompt)}">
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
        ? `<div class="askchat__status"><span class="askchat__pulse"></span>${escapeHtml(m.status)}</div>`
        : '';

      const actionsHtml = !isUser && Array.isArray(m.actions) && m.actions.length > 0
        ? `<div class="askchat__chips askchat__chips--actions">
            ${m.actions
              .map(
                (a, aIdx) => `
                <button type="button" class="askchat__chip askchat__chip--action press" data-msg-idx="${idx}" data-action-idx="${aIdx}">
                  <span>${actionIcon(a.type)}</span>
                  <span>${escapeHtml(a.label || a.type)}</span>
                </button>`
              )
              .join('')}
          </div>`
        : '';

      const citesHtml = !isUser && Array.isArray(m.citations) && m.citations.length > 0
        ? `<div class="askchat__cites">
            <span class="askchat__cites-label">Sources:</span>
            ${m.citations
              .map(
                (c, cIdx) =>
                  `<span class="askchat__cite" title="${escapeHtml(c.sourceType || 'knowledge')}">[S${c.index || cIdx + 1}] ${escapeHtml(c.title)}</span>`
              )
              .join('')}
          </div>`
        : '';

      const followupsHtml = !isUser && idx === messages.length - 1 && !streaming && Array.isArray(m.followups) && m.followups.length > 0
        ? `<div class="askchat__chips askchat__chips--followups">
            ${m.followups
              .map(
                (f) => `
                <button type="button" class="askchat__chip askchat__chip--followup press" data-prompt="${escapeHtml(f.prompt)}">
                  ${escapeHtml(f.label)}
                </button>`
              )
              .join('')}
          </div>`
        : '';

      return `
        <div class="askchat__msg askchat__msg--${isUser ? 'user' : 'assistant'}">
          ${statusHtml}
          <div class="askchat__bubble">${formatSafeMarkdown(m.content || (m.streaming ? '...' : ''))}</div>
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
  if (input) input.disabled = streaming;
  if (btnSend) {
    btnSend.disabled = streaming;
    btnSend.textContent = streaming ? '...' : 'Send';
  }
}

async function sendPrompt(promptText) {
  const clean = String(promptText || '').trim();
  if (!clean || streaming) return;

  const historyPayload = messages
    .filter((m) => m.content)
    .slice(-8)
    .map((m) => ({ role: m.role, content: m.content }));

  messages.push({ role: 'user', content: clean });
  const assistantMsg = {
    role: 'assistant',
    content: '',
    status: 'Starting...',
    citations: [],
    actions: [],
    followups: [],
    streaming: true,
  };
  messages.push(assistantMsg);

  streaming = true;
  updateInputState();
  renderChatBody();

  const input = $('#askChatInput');
  if (input) input.value = '';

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
          // Auto-execute Map Action immediately on CesiumJS!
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

async function renderHistoryPanel() {
  const panel = $('#askChatHistory');
  if (!panel) return;
  if (!historyOpen) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  if (!getState().masuk) {
    panel.innerHTML = `<p class="askchat__hist-empty">Sign in as a Member to save and browse Ask JakSafe chat history across sessions.</p>`;
    return;
  }

  panel.innerHTML = `<p class="askchat__hist-empty">Loading saved chats...</p>`;
  try {
    const res = await daftarSesiChat();
    const list = res?.sessions || [];
    if (list.length === 0) {
      panel.innerHTML = `<p class="askchat__hist-empty">No saved chat sessions yet.</p>`;
      return;
    }
    panel.innerHTML = list
      .map(
        (s) => `
        <div class="askchat__hist-row">
          <button type="button" class="askchat__hist-load" data-session-id="${escapeHtml(s.sessionId)}">
            <span class="askchat__hist-title">${escapeHtml(s.title)}</span>
            <span class="askchat__hist-meta">${s.messageCount || 0} msgs</span>
          </button>
          <button type="button" class="askchat__hist-del" data-delete-id="${escapeHtml(s.sessionId)}" title="Delete chat">×</button>
        </div>`
      )
      .join('');
  } catch {
    panel.innerHTML = `<p class="askchat__hist-empty">Unable to load saved sessions right now.</p>`;
  }
}

function toggleDrawer(forceOpen) {
  const drawer = $('#askChatDrawer');
  const fab = $('#btnAskJakSafeFab');
  if (!drawer || !fab) return;
  const shouldOpen = typeof forceOpen === 'boolean' ? forceOpen : drawer.hidden;
  drawer.hidden = !shouldOpen;
  fab.setAttribute('aria-expanded', String(shouldOpen));
  if (shouldOpen) {
    renderChatBody();
    $('#askChatInput')?.focus();
  }
}

export function pasangPengendaliChat() {
  const fab = $('#btnAskJakSafeFab');
  const drawer = $('#askChatDrawer');
  const btnClose = $('#btnAskChatClose');
  const btnNew = $('#btnAskChatNew');
  const btnHist = $('#btnAskChatHistory');
  const form = $('#askChatForm');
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
        if (!drawer.hidden && messages.length === 0) renderChatBody();
      }
    })
    .catch(() => {});

  fab.addEventListener('click', () => toggleDrawer());
  btnClose?.addEventListener('click', () => toggleDrawer(false));

  btnNew?.addEventListener('click', () => {
    if (activeAbort) activeAbort.abort();
    activeSessionId = null;
    messages = [];
    historyOpen = false;
    if (histPanel) histPanel.hidden = true;
    saveGuestMessages();
    renderChatBody();
  });

  btnHist?.addEventListener('click', () => {
    historyOpen = !historyOpen;
    renderHistoryPanel();
  });

  form?.addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('#askChatInput');
    sendPrompt(input?.value || '');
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
    const loadBtn = e.target.closest('[data-session-id]');
    if (loadBtn) {
      try {
        const res = await ambilSesiChat(loadBtn.dataset.sessionId);
        if (res?.session) {
          activeSessionId = res.session.sessionId;
          messages = res.session.messages || [];
          historyOpen = false;
          histPanel.hidden = true;
          renderChatBody();
        }
      } catch {
        toast('Failed to open chat session.');
      }
      return;
    }

    const delBtn = e.target.closest('[data-delete-id]');
    if (delBtn) {
      const sid = delBtn.dataset.deleteId;
      try {
        await hapusSesiChat(sid);
        if (activeSessionId === sid) {
          activeSessionId = null;
          messages = [];
          renderChatBody();
        }
        renderHistoryPanel();
      } catch {
        toast('Failed to delete chat session.');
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
}
