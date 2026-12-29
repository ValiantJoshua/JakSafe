// Offline CLI script to build backend/src/data/rag_index.json with Gemini Embeddings.
// Supports incremental resume (reuses existing vectors for unchanged chunks) and
// automatic 429 retry-after backoff for Gemini free-tier rate limits.
// Usage: npm run rag:index [-- --bm25-only] [-- --force]

import 'dotenv/config';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { buildRagCorpus } from '../rag/corpusBuilder.js';
import { embedBatch, getEmbeddingConfig } from '../rag/embedder.js';
import { DEFAULT_RAG_INDEX_PATH } from '../rag/retriever.js';
import { writeJsonFileAtomic } from '../utils/atomicJson.js';

const bm25Only = process.argv.includes('--bm25-only');
const forceRebuild = process.argv.includes('--force');

function chunkText(c) {
  return `${c.title}\n${c.content}`;
}

function hashText(str) {
  return crypto.createHash('sha256').update(str).digest('hex').slice(0, 16);
}

function loadExistingVectorMap(targetModel, targetDim) {
  const map = new Map();
  if (forceRebuild) return map;
  try {
    const existing = JSON.parse(fs.readFileSync(DEFAULT_RAG_INDEX_PATH, 'utf8'));
    if (existing.model && existing.model !== targetModel) return map;
    if (existing.outputDimensionality && existing.outputDimensionality !== targetDim) return map;
    const chunks = existing.chunks || [];
    const vectors = existing.vectors || [];
    for (let i = 0; i < chunks.length; i++) {
      if (Array.isArray(vectors[i]) && vectors[i].length === targetDim) {
        map.set(`${chunks[i].id}:${hashText(chunkText(chunks[i]))}`, vectors[i]);
      }
    }
  } catch {
    // No prior index yet
  }
  return map;
}

async function main() {
  const chunks = buildRagCorpus({ includeCameras: true });
  const cfg = getEmbeddingConfig();
  console.log(`[rag:index] Built corpus with ${chunks.length} chunks.`);

  const existingMap = loadExistingVectorMap(cfg.model, cfg.outputDimensionality);
  const vectors = chunks.map((c) => existingMap.get(`${c.id}:${hashText(chunkText(c))}`) || null);
  const missingIndices = [];
  for (let i = 0; i < chunks.length; i++) {
    if (!vectors[i]) missingIndices.push(i);
  }

  let reused = chunks.length - missingIndices.length;
  if (reused > 0) {
    console.log(`[rag:index] Reused ${reused}/${chunks.length} existing vectors; ${missingIndices.length} remaining.`);
  }

  if (!bm25Only && cfg.hasApiKey && missingIndices.length > 0) {
    console.log(`[rag:index] Embedding ${missingIndices.length} chunks via ${cfg.model} (dim=${cfg.outputDimensionality})...`);
    const missingTexts = missingIndices.map((idx) => chunkText(chunks[idx]));
    const res = await embedBatch(missingTexts, {
      model: cfg.model,
      outputDimensionality: cfg.outputDimensionality,
      onProgress: (done, total, note) => {
        if (note) console.log(`[rag:index] ${note}`);
        else console.log(`[rag:index] Embedded ${reused + done}/${chunks.length}`);
      },
      onBatchDone: (partialVecs) => {
        for (let k = 0; k < missingIndices.length; k++) {
          if (partialVecs[k]) vectors[missingIndices[k]] = partialVecs[k];
        }
        const countNow = vectors.filter((v) => Array.isArray(v)).length;
        writeJsonFileAtomic(DEFAULT_RAG_INDEX_PATH, {
          version: 1,
          model: cfg.model,
          outputDimensionality: cfg.outputDimensionality,
          embeddedAt: new Date().toISOString(),
          chunkCount: chunks.length,
          embeddedCount: countNow,
          chunks,
          vectors,
        });
      },
    });
    for (let k = 0; k < missingIndices.length; k++) {
      if (res.vectors[k]) vectors[missingIndices[k]] = res.vectors[k];
    }
    if (res.error) {
      console.warn(`[rag:index] Embedding stopped early (${res.error}); progress saved atomically.`);
    }
  } else if (bm25Only || !cfg.hasApiKey) {
    console.log('[rag:index] Running in BM25-only mode (no GEMINI_API_KEY or --bm25-only).');
  }

  const embeddedCount = vectors.filter((v) => Array.isArray(v) && v.length > 0).length;
  const payload = {
    version: 1,
    model: embeddedCount > 0 ? cfg.model : null,
    outputDimensionality: embeddedCount > 0 ? cfg.outputDimensionality : null,
    embeddedAt: new Date().toISOString(),
    chunkCount: chunks.length,
    embeddedCount,
    chunks,
    vectors,
  };

  writeJsonFileAtomic(DEFAULT_RAG_INDEX_PATH, payload);
  console.log(`[rag:index] Saved ${DEFAULT_RAG_INDEX_PATH} (${chunks.length} chunks, ${embeddedCount} vectors).`);
}

main().catch((err) => {
  console.error('[rag:index] Failed:', err);
  process.exit(1);
});
