// Gemini Embeddings wrapper with graceful Zero-Key fallback and cosine math.

import { GoogleGenerativeAI } from '@google/generative-ai';

export const DEFAULT_EMBEDDING_MODEL = 'gemini-embedding-001';
export const DEFAULT_EMBEDDING_DIM = 768;
const EMBED_TIMEOUT_MS = 10000;

export function getEmbeddingConfig() {
  return {
    model: process.env.GEMINI_EMBEDDING_MODEL || DEFAULT_EMBEDDING_MODEL,
    outputDimensionality: Number(process.env.GEMINI_EMBEDDING_DIM) || DEFAULT_EMBEDDING_DIM,
    hasApiKey: Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()),
  };
}

function quantizeVector(values) {
  return values.map((v) => Math.round(Number(v) * 10000) / 10000);
}

/**
 * Compute cosine similarity between two equal-length numeric vectors.
 * Returns 0 if either vector is missing, mismatched, or zero-norm.
 */
export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA <= 0 || normB <= 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Embedding request timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Embed a single text via Gemini Embedding API.
 * Returns a float[] vector, or null if API key is absent or request fails.
 */
export async function embedText(
  text,
  {
    taskType = 'RETRIEVAL_QUERY',
    apiKey = process.env.GEMINI_API_KEY,
    model = process.env.GEMINI_EMBEDDING_MODEL || DEFAULT_EMBEDDING_MODEL,
    outputDimensionality = Number(process.env.GEMINI_EMBEDDING_DIM) || DEFAULT_EMBEDDING_DIM,
    timeoutMs = EMBED_TIMEOUT_MS,
  } = {}
) {
  const clean = String(text || '').trim();
  if (!clean || !apiKey || !String(apiKey).trim()) return null;

  try {
    const genAI = new GoogleGenerativeAI(String(apiKey).trim());
    const embModel = genAI.getGenerativeModel({ model });
    const req = {
      content: { parts: [{ text: clean }] },
      taskType,
      outputDimensionality,
    };
    const res = await withTimeout(embModel.embedContent(req), timeoutMs);
    const values = res?.embedding?.values;
    if (!Array.isArray(values) || values.length === 0) return null;
    return quantizeVector(values);
  } catch {
    return null;
  }
}

function parseRetryDelayMs(err) {
  const msg = String(err?.message || '');
  const m = msg.match(/retry in\s+([\d.]+)s/i) || msg.match(/"retryDelay"\s*:\s*"(\d+)s"/i);
  if (m) return Math.ceil((Number(m[1]) + 2) * 1000);
  return 20000;
}

/**
 * Embed multiple documents in polite sequential batches with automatic 429 retry
 * (supports free-tier 100 req/min quotas and incremental resume).
 */
export async function embedBatch(
  texts,
  {
    taskType = 'RETRIEVAL_DOCUMENT',
    apiKey = process.env.GEMINI_API_KEY,
    model = process.env.GEMINI_EMBEDDING_MODEL || DEFAULT_EMBEDDING_MODEL,
    outputDimensionality = Number(process.env.GEMINI_EMBEDDING_DIM) || DEFAULT_EMBEDDING_DIM,
    batchSize = 25,
    maxRetriesPerBatch = 4,
    onProgress = null,
    onBatchDone = null,
  } = {}
) {
  if (!apiKey || !String(apiKey).trim()) {
    return { vectors: texts.map(() => null), embeddedCount: 0, error: 'Missing GEMINI_API_KEY' };
  }

  const genAI = new GoogleGenerativeAI(String(apiKey).trim());
  const embModel = genAI.getGenerativeModel({ model });
  const vectors = new Array(texts.length).fill(null);
  let embeddedCount = 0;

  for (let start = 0; start < texts.length; start += batchSize) {
    const slice = texts.slice(start, start + batchSize);
    const requests = slice.map((t) => ({
      content: { parts: [{ text: String(t || '').trim() }] },
      taskType,
      outputDimensionality,
    }));

    let success = false;
    let lastErr = null;
    for (let attempt = 0; attempt <= maxRetriesPerBatch; attempt++) {
      try {
        const res = await withTimeout(embModel.batchEmbedContents({ requests }), 30000);
        const list = res?.embeddings || [];
        for (let j = 0; j < list.length; j++) {
          const vals = list[j]?.values;
          if (Array.isArray(vals) && vals.length > 0) {
            vectors[start + j] = quantizeVector(vals);
            embeddedCount++;
          }
        }
        success = true;
        break;
      } catch (err) {
        lastErr = err;
        const msg = String(err?.message || '');
        const isRateLimit = msg.includes('429') || msg.includes('Too Many Requests') || msg.includes('Quota');
        if (!isRateLimit || attempt >= maxRetriesPerBatch) break;
        const waitMs = parseRetryDelayMs(err);
        if (typeof onProgress === 'function') {
          onProgress(start, texts.length, `rate-limited (429), retrying in ${Math.round(waitMs / 1000)}s...`);
        }
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }

    if (!success) {
      return {
        vectors,
        embeddedCount,
        error: lastErr?.message || 'batchEmbedContents failed',
      };
    }

    if (typeof onBatchDone === 'function') onBatchDone(vectors, embeddedCount);
    if (typeof onProgress === 'function') {
      onProgress(Math.min(start + batchSize, texts.length), texts.length, null);
    }
  }

  return { vectors, embeddedCount, error: null };
}
