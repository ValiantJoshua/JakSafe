// Dual-mode ChatSession persistence (MongoDB Atlas + automatic atomicJson.js fallback).
// Enforces strict user isolation so members only access their own chat history.

import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { isMongoConnected } from './mongoClient.js';
import { readJsonFile, writeJsonFileAtomic } from '../utils/atomicJson.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CHAT_PATH = path.resolve(__dirname, '../data/jaksafe_chat_sessions.json');
const MAX_MESSAGES_PER_SESSION = 40;
const MAX_SESSIONS_PER_USER = 30;

export function isValidSessionId(sid) {
  return typeof sid === 'string' && /^chat_[a-f0-9]{16}$/.test(sid.trim());
}

export function getChatStoragePath() {
  return process.env.JAKSAFE_CHAT_STORAGE_PATH
    ? path.resolve(process.env.JAKSAFE_CHAT_STORAGE_PATH)
    : DEFAULT_CHAT_PATH;
}

const ChatMessageSubSchema = new mongoose.Schema(
  {
    role: { type: String, enum: ['user', 'assistant'], required: true },
    content: { type: String, required: true },
    citations: { type: Array, default: [] },
    actions: { type: Array, default: [] },
    followups: { type: Array, default: [] },
    createdAt: { type: String, default: () => new Date().toISOString() },
  },
  { _id: false }
);

const ChatSessionSchema = new mongoose.Schema(
  {
    sessionId: { type: String, required: true, index: true },
    userId: { type: String, required: true, index: true },
    title: { type: String, default: 'Ask JakSafe Chat' },
    messages: { type: [ChatMessageSubSchema], default: [] },
  },
  { timestamps: true }
);

ChatSessionSchema.index({ userId: 1, sessionId: 1 }, { unique: true });

export const ChatSession =
  mongoose.models.ChatSession || mongoose.model('ChatSession', ChatSessionSchema);

function readLocalStore() {
  return readJsonFile(getChatStoragePath(), () => ({ sessions: [] }));
}

function writeLocalStore(data) {
  writeJsonFileAtomic(getChatStoragePath(), data);
}

function makeTitle(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return 'Ask JakSafe Chat';
  return clean.length > 60 ? `${clean.slice(0, 57)}...` : clean;
}

function sanitizeMessage(msg) {
  return {
    role: msg.role === 'assistant' ? 'assistant' : 'user',
    content: String(msg.content || '').slice(0, 4000),
    citations: Array.isArray(msg.citations) ? msg.citations.slice(0, 6) : [],
    actions: Array.isArray(msg.actions)
      ? msg.actions.slice(0, 4).map((a) => ({
        type: a.type,
        label: a.label || a.type,
        lat: a.lat ?? null,
        lon: a.lon ?? null,
        cameraId: a.camera?.id || a.cameraId || null,
        originLabel: a.originLabel || null,
        destinationLabel: a.destinationLabel || null,
        profile: a.profile || null,
      }))
      : [],
    followups: Array.isArray(msg.followups) ? msg.followups.slice(0, 4) : [],
    createdAt: msg.createdAt || new Date().toISOString(),
  };
}

export async function appendChatTurn({ userId, sessionId = null, userMessage, assistantMessage }) {
  if (!userId) return null;
  const uid = String(userId);
  const requestedSid = isValidSessionId(sessionId) ? sessionId.trim() : null;
  const mintFreshId = () => `chat_${crypto.randomBytes(8).toString('hex')}`;

  const uMsg = sanitizeMessage({ role: 'user', content: userMessage });
  const aMsg = sanitizeMessage({ role: 'assistant', ...assistantMessage });
  const nowIso = new Date().toISOString();

  if (isMongoConnected()) {
    let doc = requestedSid ? await ChatSession.findOne({ sessionId: requestedSid, userId: uid }) : null;
    if (!doc) {
      doc = new ChatSession({
        sessionId: mintFreshId(),
        userId: uid,
        title: makeTitle(userMessage),
        messages: [uMsg, aMsg],
      });
      await doc.save();

      const overflow = await ChatSession.find({ userId: uid })
        .sort({ updatedAt: -1 })
        .skip(MAX_SESSIONS_PER_USER)
        .select('_id')
        .lean();
      if (overflow.length > 0) {
        await ChatSession.deleteMany({ _id: { $in: overflow.map((d) => d._id) } });
      }
    } else {
      doc.messages.push(uMsg, aMsg);
      if (doc.messages.length > MAX_MESSAGES_PER_SESSION) {
        doc.messages = doc.messages.slice(-MAX_MESSAGES_PER_SESSION);
      }
      await doc.save();
    }
    return {
      sessionId: doc.sessionId,
      title: doc.title,
      updatedAt: doc.updatedAt?.toISOString?.() || nowIso,
      messageCount: doc.messages.length,
    };
  }

  const store = readLocalStore();
  let existing = requestedSid
    ? store.sessions.find((s) => s.sessionId === requestedSid && s.userId === uid)
    : null;
  if (!existing) {
    existing = {
      sessionId: mintFreshId(),
      userId: uid,
      title: makeTitle(userMessage),
      messages: [uMsg, aMsg],
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    store.sessions.unshift(existing);

    // Keep per-user cap clean
    let countForUser = 0;
    store.sessions = store.sessions.filter((s) => {
      if (s.userId !== uid) return true;
      countForUser++;
      return countForUser <= MAX_SESSIONS_PER_USER;
    });
  } else {
    existing.messages.push(uMsg, aMsg);
    if (existing.messages.length > MAX_MESSAGES_PER_SESSION) {
      existing.messages = existing.messages.slice(-MAX_MESSAGES_PER_SESSION);
    }
    existing.updatedAt = nowIso;
  }

  writeLocalStore(store);
  return {
    sessionId: existing.sessionId,
    title: existing.title,
    updatedAt: existing.updatedAt,
    messageCount: existing.messages.length,
  };
}

export async function listUserChatSessions(userId, { limit = 20 } = {}) {
  const uid = String(userId);
  if (isMongoConnected()) {
    const docs = await ChatSession.find({ userId: uid })
      .sort({ updatedAt: -1 })
      .limit(limit)
      .lean();
    return docs.map((d) => ({
      sessionId: d.sessionId,
      title: d.title,
      messageCount: Array.isArray(d.messages) ? d.messages.length : 0,
      updatedAt: d.updatedAt ? new Date(d.updatedAt).toISOString() : null,
      createdAt: d.createdAt ? new Date(d.createdAt).toISOString() : null,
    }));
  }

  const store = readLocalStore();
  return store.sessions
    .filter((s) => s.userId === uid)
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
    .slice(0, limit)
    .map((s) => ({
      sessionId: s.sessionId,
      title: s.title,
      messageCount: Array.isArray(s.messages) ? s.messages.length : 0,
      updatedAt: s.updatedAt || null,
      createdAt: s.createdAt || null,
    }));
}

export async function getUserChatSession(userId, sessionId) {
  const uid = String(userId);
  const sid = String(sessionId || '').trim();
  if (!sid) return null;

  if (isMongoConnected()) {
    const doc = await ChatSession.findOne({ sessionId: sid, userId: uid }).lean();
    if (!doc) return null;
    return {
      sessionId: doc.sessionId,
      title: doc.title,
      messages: doc.messages || [],
      updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null,
    };
  }

  const store = readLocalStore();
  const found = store.sessions.find((s) => s.sessionId === sid && s.userId === uid);
  if (!found) return null;
  return {
    sessionId: found.sessionId,
    title: found.title,
    messages: found.messages || [],
    updatedAt: found.updatedAt || null,
  };
}

export async function deleteUserChatSession(userId, sessionId) {
  const uid = String(userId);
  const sid = String(sessionId || '').trim();
  if (!sid) return false;

  if (isMongoConnected()) {
    const res = await ChatSession.deleteOne({ sessionId: sid, userId: uid });
    return res.deletedCount > 0;
  }

  const store = readLocalStore();
  const before = store.sessions.length;
  store.sessions = store.sessions.filter((s) => !(s.sessionId === sid && s.userId === uid));
  if (store.sessions.length === before) return false;
  writeLocalStore(store);
  return true;
}
