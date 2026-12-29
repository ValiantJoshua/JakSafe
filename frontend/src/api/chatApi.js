/*
   Client API untuk Ask JakSafe Chatbot (SSE Streaming + Starter Cards + Chat Sessions).
*/

import { minta, urlSumberDaya } from './httpClient.js';
import { getState } from '../state/appState.js';

function authHeaders() {
  const token = getState().token;
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export async function ambilStarterChat() {
  return minta('/chat/starters', { metode: 'GET', timeoutMs: 8000 });
}

export async function daftarSesiChat() {
  return minta('/chat/sessions', {
    metode: 'GET',
    headers: authHeaders(),
    timeoutMs: 8000,
  });
}

export async function ambilSesiChat(sessionId) {
  return minta(`/chat/sessions/${encodeURIComponent(sessionId)}`, {
    metode: 'GET',
    headers: authHeaders(),
    timeoutMs: 8000,
  });
}

export async function hapusSesiChat(sessionId) {
  return minta(`/chat/sessions/${encodeURIComponent(sessionId)}`, {
    metode: 'DELETE',
    headers: authHeaders(),
    timeoutMs: 8000,
  });
}

/**
 * Stream Ask JakSafe response via Server-Sent Events (POST /api/chat/stream).
 */
export async function streamAskJakSafe({
  message,
  history = [],
  sessionId = null,
  signal = null,
  onEvent = () => {},
}) {
  const url = urlSumberDaya('/chat/stream');
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      ...authHeaders(),
    },
    body: JSON.stringify({ message, history, sessionId }),
    signal,
  });

  if (!res.ok) {
    let errMsg = `Request failed (${res.status})`;
    try {
      const j = await res.json();
      if (j?.error) errMsg = j.error;
    } catch {
      // ignore non-JSON
    }
    throw new Error(errMsg);
  }

  const reader = res.body?.getReader();
  if (!reader) {
    throw new Error('Streaming response tidak didukung oleh browser ini.');
  }

  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  const dispatchBlock = (block) => {
    const lines = block.split(/\r?\n/);
    let eventName = 'message';
    const dataLines = [];
    for (const line of lines) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (dataLines.length === 0) return;
    const rawData = dataLines.join('\n');
    try {
      onEvent(eventName, JSON.parse(rawData));
    } catch {
      onEvent(eventName, { text: rawData });
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split(/\r?\n\r?\n/);
    buffer = parts.pop() || '';
    for (const block of parts) {
      if (block.trim()) dispatchBlock(block);
    }
  }
  if (buffer.trim()) {
    dispatchBlock(buffer);
  }
}
