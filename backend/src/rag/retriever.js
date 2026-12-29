// Hybrid RAG Retriever: combines Gemini dense embeddings (Cosine Similarity)
// with Okapi BM25 lexical search, protected by a zero-latency Query Gate,
// relevance thresholding, and automatic Zero-Key BM25 fallback.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRagCorpus } from './corpusBuilder.js';
import { BM25Index } from './bm25.js';
import { shouldRunRag } from './queryGate.js';
import { embedText, cosineSimilarity } from './embedder.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_RAG_INDEX_PATH = path.resolve(__dirname, '../data/rag_index.json');

const DEFAULT_VECTOR_WEIGHT = 0.65;
const DEFAULT_BM25_WEIGHT = 0.35;
const DEFAULT_TOP_K = 5;
const DEFAULT_HYBRID_MIN_SCORE = 0.42;
const DEFAULT_BM25_MIN_RAW_SCORE = 1.6;

let cachedState = {
  filePath: null,
  mtimeMs: -1,
  chunks: [],
  vectors: [],
  hasVectors: false,
  bm25: null,
  meta: null,
};

export function resolveRagIndexPath(customPath = null) {
  if (customPath) return path.resolve(customPath);
  if (process.env.RAG_INDEX_PATH) return path.resolve(process.cwd(), process.env.RAG_INDEX_PATH);
  return DEFAULT_RAG_INDEX_PATH;
}

/**
 * Load rag_index.json (if available) or dynamically build an in-memory BM25 index
 * from the live JakSafe corpus so Zero-Key / test environments always work.
 */
export function loadRagIndex({ forceReload = false, indexPath = null } = {}) {
  const target = resolveRagIndexPath(indexPath);
  let stat = null;
  try {
    stat = fs.statSync(target);
  } catch {
    stat = null;
  }

  if (
    !forceReload
    && cachedState.bm25
    && cachedState.filePath === target
    && cachedState.mtimeMs === (stat ? stat.mtimeMs : 0)
  ) {
    return cachedState;
  }

  let chunks = [];
  let vectors = [];
  let meta = { source: 'live-corpus-fallback', model: null, embeddedAt: null, embeddedCount: 0 };

  if (stat) {
    try {
      const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (Array.isArray(parsed?.chunks) && parsed.chunks.length > 0) {
        chunks = parsed.chunks;
        vectors = Array.isArray(parsed.vectors) ? parsed.vectors : chunks.map(() => null);
        meta = {
          source: 'rag_index.json',
          model: parsed.model || null,
          outputDimensionality: parsed.outputDimensionality || null,
          embeddedAt: parsed.embeddedAt || null,
          embeddedCount: vectors.filter((v) => Array.isArray(v) && v.length > 0).length,
        };
      }
    } catch {
      chunks = [];
    }
  }

  if (chunks.length === 0) {
    chunks = buildRagCorpus({ includeCameras: true });
    vectors = chunks.map(() => null);
  }

  const hasVectors = vectors.some((v) => Array.isArray(v) && v.length > 0);
  const bm25 = new BM25Index(chunks);

  cachedState = {
    filePath: target,
    mtimeMs: stat ? stat.mtimeMs : 0,
    chunks,
    vectors,
    hasVectors,
    bm25,
    meta,
  };
  return cachedState;
}

export function resetRagCache() {
  cachedState = {
    filePath: null,
    mtimeMs: -1,
    chunks: [],
    vectors: [],
    hasVectors: false,
    bm25: null,
    meta: null,
  };
}

export function getRagStats({ indexPath = null } = {}) {
  const idx = loadRagIndex({ indexPath });
  const byType = {};
  for (const c of idx.chunks) {
    byType[c.sourceType] = (byType[c.sourceType] || 0) + 1;
  }
  return {
    totalChunks: idx.chunks.length,
    byType,
    hasVectors: idx.hasVectors,
    embeddedCount: idx.meta?.embeddedCount || 0,
    model: idx.meta?.model || null,
    embeddedAt: idx.meta?.embeddedAt || null,
    source: idx.meta?.source || 'unknown',
  };
}

/**
 * Retrieve relevant JakSafe knowledge chunks using Hybrid RAG (Cosine + BM25)
 * with Query Gate pre-filtering and automatic BM25 fallback.
 */
export async function retrieveContext(
  query,
  {
    topK = DEFAULT_TOP_K,
    minScore = DEFAULT_HYBRID_MIN_SCORE,
    bm25MinRaw = DEFAULT_BM25_MIN_RAW_SCORE,
    sourceTypes = null,
    vectorWeight = DEFAULT_VECTOR_WEIGHT,
    bm25Weight = DEFAULT_BM25_WEIGHT,
    skipVector = false,
    bypassGate = false,
    indexPath = null,
    embedFn = embedText,
  } = {}
) {
  if (!bypassGate) {
    const gate = shouldRunRag(query);
    if (!gate.run) {
      return {
        skipped: true,
        reason: gate.reason,
        mode: 'skipped',
        query: String(query || '').trim(),
        results: [],
        citations: [],
      };
    }
  }

  const idx = loadRagIndex({ indexPath });
  const allowedTypes = Array.isArray(sourceTypes) && sourceTypes.length > 0
    ? new Set(sourceTypes)
    : null;

  const { scores: bm25Raw, matchedCounts, queryTokenCount } = idx.bm25.scoreWithCoverage(query);
  let maxBm25 = 0;
  for (let i = 0; i < bm25Raw.length; i++) {
    if (bm25Raw[i] > maxBm25) maxBm25 = bm25Raw[i];
  }

  let queryVector = null;
  if (!skipVector && idx.hasVectors && typeof embedFn === 'function') {
    try {
      queryVector = await embedFn(query, { taskType: 'RETRIEVAL_QUERY' });
    } catch {
      queryVector = null;
    }
  }

  const useHybrid = Array.isArray(queryVector) && queryVector.length > 0;
  const mode = useHybrid ? 'hybrid' : 'bm25-fallback';
  const scored = [];

  for (let i = 0; i < idx.chunks.length; i++) {
    const chunk = idx.chunks[i];
    if (allowedTypes && !allowedTypes.has(chunk.sourceType)) continue;

    const rawB = bm25Raw[i];
    const matched = matchedCounts[i];
    const normB = maxBm25 > 0 ? rawB / maxBm25 : 0;
    const passesLexical = rawB >= bm25MinRaw && (queryTokenCount < 4 || matched >= 2);

    if (useHybrid) {
      const docVec = idx.vectors[i];
      const cos = Array.isArray(docVec) ? Math.max(0, cosineSimilarity(queryVector, docVec)) : 0;
      const finalScore = vectorWeight * cos + bm25Weight * normB;

      // Require meaningful semantic OR lexical signal so off-topic queries don't pollute context
      if (finalScore >= minScore && (cos >= 0.62 || passesLexical)) {
        scored.push({
          ...chunk,
          score: Math.round(finalScore * 1000) / 1000,
          vectorScore: Math.round(cos * 1000) / 1000,
          bm25Score: Math.round(rawB * 1000) / 1000,
        });
      }
    } else if (passesLexical) {
      scored.push({
        ...chunk,
        score: Math.round(normB * 1000) / 1000,
        vectorScore: null,
        bm25Score: Math.round(rawB * 1000) / 1000,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || b.bm25Score - a.bm25Score);
  const results = scored.slice(0, Math.max(1, topK));

  const citations = results.map((r, pos) => ({
    index: pos + 1,
    id: r.id,
    title: r.title,
    sourceType: r.sourceType,
    score: r.score,
    metadata: r.metadata || {},
  }));

  return {
    skipped: false,
    reason: 'retrieved',
    mode,
    query: String(query || '').trim(),
    results,
    citations,
  };
}

/**
 * Format retrieved RAG chunks into a compact prompt block for Gemini.
 */
export function formatRagContextForPrompt(retrieval) {
  if (!retrieval || retrieval.skipped || !Array.isArray(retrieval.results) || retrieval.results.length === 0) {
    return '';
  }

  const lines = [
    '[JAKSAFE_KNOWLEDGE_BASE_CONTEXT]',
    'Use the verified domain facts below when relevant. Do not invent camera IDs, risk rules, or corridor data not supported here or by live tools.',
  ];

  for (let i = 0; i < retrieval.results.length; i++) {
    const r = retrieval.results[i];
    const metaHints = [];
    if (r.metadata?.cameraId) metaHints.push(`cameraId=${r.metadata.cameraId}`);
    if (Number.isFinite(r.metadata?.lat) && Number.isFinite(r.metadata?.lon)) {
      metaHints.push(`coords=${r.metadata.lat},${r.metadata.lon}`);
    }
    const hintStr = metaHints.length ? ` (${metaHints.join(', ')})` : '';
    lines.push(`[S${i + 1}] ${r.title}${hintStr}: ${r.content}`);
  }

  lines.push('[/JAKSAFE_KNOWLEDGE_BASE_CONTEXT]');
  return lines.join('\n');
}
