import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createApp } from '../src/app.js';
import { resolvePlaceText, runAskJakSafeChat } from '../src/agent/chatAgent.js';

function parseSseText(raw) {
  const events = [];
  const blocks = String(raw || '').split(/\r?\n\r?\n/);
  for (const b of blocks) {
    if (!b.trim()) continue;
    let event = 'message';
    const dataLines = [];
    for (const line of b.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length > 0) {
      events.push({ event, data: JSON.parse(dataLines.join('\n')) });
    }
  }
  return events;
}

test('Ask JakSafe Chat: SSE streaming, RAG citations, Zero-Key fallback, and Member session isolation', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jaksafe-chat-int-'));
  const prevStorage = process.env.JAKSAFE_LOCAL_STORAGE_PATH;
  const prevChat = process.env.JAKSAFE_CHAT_STORAGE_PATH;
  const prevKey = process.env.GEMINI_API_KEY;

  process.env.JAKSAFE_LOCAL_STORAGE_PATH = path.join(tmpDir, 'users.json');
  process.env.JAKSAFE_CHAT_STORAGE_PATH = path.join(tmpDir, 'chats.json');
  process.env.GEMINI_API_KEY = ''; // Deterministic Zero-Key test mode

  const app = createApp();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    if (prevStorage === undefined) delete process.env.JAKSAFE_LOCAL_STORAGE_PATH;
    else process.env.JAKSAFE_LOCAL_STORAGE_PATH = prevStorage;
    if (prevChat === undefined) delete process.env.JAKSAFE_CHAT_STORAGE_PATH;
    else process.env.JAKSAFE_CHAT_STORAGE_PATH = prevChat;
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Gazetteer place resolver check (exact landmarks match; specific street addresses bypass to live geocoder)
  assert.ok(resolvePlaceText('Simpang Grogol'));
  assert.ok(resolvePlaceText('Blok M'));
  assert.ok(resolvePlaceText('Pasar Tanah Abang'));
  assert.equal(resolvePlaceText('Jl. Gunuk Raya No. 8'), null);
  assert.equal(resolvePlaceText('Stasiun Pasar Tanjung Barat'), null);

  // 2. GET /api/chat/starters
  const startersRes = await fetch(`${baseUrl}/api/chat/starters`);
  assert.equal(startersRes.status, 200);
  const startersJson = await startersRes.json();
  assert.equal(startersJson.ok, true);
  assert.ok(Array.isArray(startersJson.starters) && startersJson.starters.length >= 4);
  assert.ok(startersJson.rag.totalChunks >= 300);

  // 3. Input validation (400 on empty & > 1200 chars)
  const emptyRes = await fetch(`${baseUrl}/api/chat/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: '   ' }),
  });
  assert.equal(emptyRes.status, 400);

  const longRes = await fetch(`${baseUrl}/api/chat/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'a'.repeat(1300) }),
  });
  assert.equal(longRes.status, 400);

  // 4. Guest chitchat SSE -> RAG skipped, 0 map actions
  const greetRes = await fetch(`${baseUrl}/api/chat/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'Halo!' }),
  });
  assert.equal(greetRes.status, 200);
  assert.ok(greetRes.headers.get('content-type').includes('text/event-stream'));
  const greetEvents = parseSseText(await greetRes.text());
  const greetDone = greetEvents.find((e) => e.event === 'done');
  assert.ok(greetDone);
  assert.equal(greetDone.data.ragMode, 'skipped');
  assert.equal(greetDone.data.actionCount, 0);
  assert.ok(greetEvents.some((e) => e.event === 'delta'));
  assert.ok(greetEvents.some((e) => e.event === 'followups'));

  // 5. Guest domain query -> RAG citations included
  const floodRes = await fetch(`${baseUrl}/api/chat/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'Apakah Simpang Kuningan Mampang sering banjir?' }),
  });
  assert.equal(floodRes.status, 200);
  const floodEvents = parseSseText(await floodRes.text());
  const citesEv = floodEvents.find((e) => e.event === 'citations');
  assert.ok(citesEv && citesEv.data.citations.length > 0);
  assert.ok(citesEv.data.citations.some((c) => c.id === 'corridor-mampang-kuningan'));

  // 6. Sessions require auth (401 when unauthenticated)
  const unauthSessions = await fetch(`${baseUrl}/api/chat/sessions`);
  assert.equal(unauthSessions.status, 401);

  // 7. Register two members and verify persistence + strict user isolation
  const regA = await (await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'User A', email: 'chatA@example.com', password: 'Password123!' }),
  })).json();
  const regB = await (await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'User B', email: 'chatB@example.com', password: 'Password123!' }),
  })).json();

  const memberStream = await fetch(`${baseUrl}/api/chat/stream`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${regA.token}`,
    },
    body: JSON.stringify({ message: 'Bagaimana rumus skor risiko 0-100 JakSafe?' }),
  });
  const memberEvents = parseSseText(await memberStream.text());
  const memberDone = memberEvents.find((e) => e.event === 'done');
  assert.ok(memberDone?.data?.sessionId, 'Expected persisted sessionId for signed-in member');
  const sid = memberDone.data.sessionId;

  // User A can list and read their session
  const listA = await (await fetch(`${baseUrl}/api/chat/sessions`, {
    headers: { Authorization: `Bearer ${regA.token}` },
  })).json();
  assert.equal(listA.sessions.length, 1);
  assert.equal(listA.sessions[0].sessionId, sid);

  const getA = await (await fetch(`${baseUrl}/api/chat/sessions/${sid}`, {
    headers: { Authorization: `Bearer ${regA.token}` },
  })).json();
  assert.equal(getA.session.messages.length, 2);

  // User B MUST NOT read or delete User A's session
  const getB = await fetch(`${baseUrl}/api/chat/sessions/${sid}`, {
    headers: { Authorization: `Bearer ${regB.token}` },
  });
  assert.equal(getB.status, 404);

  const delB = await fetch(`${baseUrl}/api/chat/sessions/${sid}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${regB.token}` },
  });
  assert.equal(delB.status, 404);

  // User B supplying User A's sessionId or a malformed sessionId MUST NOT collide;
  // server mints fresh server-generated chat_<16hex> IDs and keeps User A's session intact.
  const spoofAttempt = await fetch(`${baseUrl}/api/chat/stream`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${regB.token}`,
    },
    body: JSON.stringify({ sessionId: sid, message: 'Halo?' }),
  });
  const spoofEvents = parseSseText(await spoofAttempt.text());
  const spoofDone = spoofEvents.find((e) => e.event === 'done');
  assert.ok(spoofDone?.data?.sessionId);
  assert.notEqual(spoofDone.data.sessionId, sid);
  assert.match(spoofDone.data.sessionId, /^chat_[a-f0-9]{16}$/);

  const malformedAttempt = await fetch(`${baseUrl}/api/chat/stream`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${regB.token}`,
    },
    body: JSON.stringify({ sessionId: '../../custom-id', message: 'Halo?' }),
  });
  const malformedEvents = parseSseText(await malformedAttempt.text());
  const malformedDone = malformedEvents.find((e) => e.event === 'done');
  assert.match(malformedDone?.data?.sessionId || '', /^chat_[a-f0-9]{16}$/);

  const getAAfter = await (await fetch(`${baseUrl}/api/chat/sessions/${sid}`, {
    headers: { Authorization: `Bearer ${regA.token}` },
  })).json();
  assert.equal(getAAfter.session.messages.length, 2);

  // Aborted signal short-circuits runAskJakSafeChat cleanly without throwing
  const abortedCtrl = new AbortController();
  abortedCtrl.abort();
  const abortedRes = await runAskJakSafeChat({
    message: 'Bagaimana kondisi Semanggi?',
    signal: abortedCtrl.signal,
  });
  assert.equal(abortedRes.modelUsed, 'aborted');
  assert.equal(abortedRes.actions.length, 0);

  // User A can delete their own session
  const delA = await fetch(`${baseUrl}/api/chat/sessions/${sid}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${regA.token}` },
  });
  assert.equal(delA.status, 200);
});
