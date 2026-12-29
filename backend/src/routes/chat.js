// REST + SSE Streaming routes for Ask JakSafe conversational assistant.
// - GET    /api/chat/starters     (public: starter prompt cards + RAG status)
// - POST   /api/chat/stream       (optionalAuth + heavyLimiter: SSE streaming chat)
// - GET    /api/chat/sessions     (requireAuth: list member's saved sessions)
// - GET    /api/chat/sessions/:id (requireAuth: get single session messages)
// - DELETE /api/chat/sessions/:id (requireAuth: delete single session)

import { Router } from 'express';
import { optionalAuth, requireAuth } from '../middleware/auth.js';
import { runAskJakSafeChat, CHAT_STARTER_CARDS } from '../agent/chatAgent.js';
import { getRagStats } from '../rag/retriever.js';
import {
  appendChatTurn,
  listUserChatSessions,
  getUserChatSession,
  deleteUserChatSession,
} from '../db/chatSessionStore.js';

const router = Router();
const MAX_MESSAGE_LEN = 1200;

function writeSse(res, event, data) {
  if (res.writableEnded) return;
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

router.get('/starters', (_req, res) => {
  res.json({
    ok: true,
    starters: CHAT_STARTER_CARDS,
    rag: getRagStats(),
  });
});

router.post('/stream', optionalAuth, async (req, res) => {
  const { message, history = [], sessionId = null } = req.body || {};
  const clean = typeof message === 'string' ? message.trim() : '';

  if (!clean) {
    return res.status(400).json({ ok: false, error: 'Pesan tidak boleh kosong.' });
  }
  if (clean.length > MAX_MESSAGE_LEN) {
    return res.status(400).json({
      ok: false,
      error: `Pesan terlalu panjang (maksimal ${MAX_MESSAGE_LEN} karakter).`,
    });
  }

  // Initialize Server-Sent Events stream
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let clientClosed = false;
  res.on('close', () => {
    if (!res.writableEnded) clientClosed = true;
  });

  try {
    const result = await runAskJakSafeChat({
      message: clean,
      history: Array.isArray(history) ? history : [],
      user: req.user || null,
      onEvent: (event, payload) => {
        if (!clientClosed) writeSse(res, event, payload);
      },
    });

    let persistedSession = null;
    if (req.user?.id) {
      try {
        persistedSession = await appendChatTurn({
          userId: req.user.id,
          sessionId,
          userMessage: clean,
          assistantMessage: {
            content: result.reply,
            citations: result.citations,
            actions: result.actions,
            followups: result.followups,
          },
        });
      } catch (err) {
        console.warn('[chat] Failed to persist chat turn:', err.message);
      }
    }

    if (!clientClosed) {
      writeSse(res, 'done', {
        sessionId: persistedSession?.sessionId || sessionId || null,
        sessionTitle: persistedSession?.title || null,
        ragMode: result.ragMode,
        modelUsed: result.modelUsed,
        citationCount: result.citations.length,
        actionCount: result.actions.length,
      });
      res.end();
    }
  } catch (err) {
    if (!clientClosed) {
      writeSse(res, 'error', { error: err?.message || 'Gagal memproses pesan Ask JakSafe.' });
      res.end();
    }
  }
});

router.get('/sessions', requireAuth, async (req, res) => {
  try {
    const sessions = await listUserChatSessions(req.user.id);
    return res.json({ ok: true, sessions });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

router.get('/sessions/:id', requireAuth, async (req, res) => {
  try {
    const session = await getUserChatSession(req.user.id, req.params.id);
    if (!session) {
      return res.status(404).json({ ok: false, error: 'Sesi percakapan tidak ditemukan.' });
    }
    return res.json({ ok: true, session });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

router.delete('/sessions/:id', requireAuth, async (req, res) => {
  try {
    const deleted = await deleteUserChatSession(req.user.id, req.params.id);
    if (!deleted) {
      return res.status(404).json({ ok: false, error: 'Sesi percakapan tidak ditemukan.' });
    }
    return res.json({ ok: true, deleted: true });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

export default router;
