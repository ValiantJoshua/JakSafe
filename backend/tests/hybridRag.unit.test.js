import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildRagCorpus } from '../src/rag/corpusBuilder.js';
import { BM25Index, tokenize } from '../src/rag/bm25.js';
import { shouldRunRag } from '../src/rag/queryGate.js';
import { cosineSimilarity, embedText } from '../src/rag/embedder.js';
import {
  retrieveContext,
  formatRagContextForPrompt,
  getRagStats,
  resetRagCache,
} from '../src/rag/retriever.js';

test('queryGate skips greetings, acknowledgments, and trivial non-domain inputs', () => {
  for (const msg of ['', '   ', 'ok', 'halo', 'Makasih!', 'Thank you', 'siap', 'mantap banget']) {
    const res = shouldRunRag(msg);
    assert.equal(res.run, false, `Expected skip for "${msg}", got ${JSON.stringify(res)}`);
  }
});

test('queryGate allows short domain queries and full navigation questions', () => {
  for (const msg of [
    'grogol',
    'pm2.5',
    'CCTV Semanggi',
    'Apakah Simpang Kuningan sering banjir?',
    'Bagaimana cara kerja skor risiko 0-100 JakSafe?',
  ]) {
    const res = shouldRunRag(msg);
    assert.equal(res.run, true, `Expected run for "${msg}", got ${JSON.stringify(res)}`);
  }
});

test('corpusBuilder includes corridors, guidelines, FAQs, and 360+ cameras without exposing raw URLs', () => {
  const chunks = buildRagCorpus({ includeCameras: true });
  const corridors = chunks.filter((c) => c.sourceType === 'corridor');
  const guidelines = chunks.filter((c) => c.sourceType === 'guideline');
  const cctvs = chunks.filter((c) => c.sourceType === 'cctv');
  const summaries = chunks.filter((c) => c.sourceType === 'cctv_summary');

  assert.equal(corridors.length, 8);
  assert.ok(guidelines.length >= 4);
  assert.equal(summaries.length, 1);
  assert.ok(cctvs.length >= 300, `Expected >= 300 camera chunks, got ${cctvs.length}`);

  // Strict privacy/SSRF invariant: no raw stream or snapshot URLs leaked in metadata or text
  for (const c of chunks) {
    assert.equal(c.metadata.url, undefined);
    assert.equal(c.metadata.hlsUrl, undefined);
    assert.ok(!/https?:\/\//i.test(c.content), `Unexpected URL in chunk ${c.id}`);
  }
});

test('BM25 tokenizer expands Jakarta aliases and ranks Grogol corridor accurately', () => {
  const toks = tokenize('Banjir di Jaksel PM2.5 tinggi', { expandAliases: true });
  assert.ok(toks.includes('jakarta'));
  assert.ok(toks.includes('selatan'));
  assert.ok(toks.includes('pm25'));

  const chunks = buildRagCorpus({ includeCameras: false });
  const idx = new BM25Index(chunks);
  const scores = idx.scoreAll('Genangan di Simpang Grogol Jl. Nurdin Raya');
  let bestIdx = 0;
  for (let i = 1; i < scores.length; i++) {
    if (scores[i] > scores[bestIdx]) bestIdx = i;
  }
  assert.equal(chunks[bestIdx].id, 'corridor-grogol-nurdin');
});

test('cosineSimilarity handles normal, orthogonal, and invalid vectors safely', () => {
  assert.ok(Math.abs(cosineSimilarity([1, 0, 0], [1, 0, 0]) - 1) < 1e-9);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([1, 2], [1]), 0);
  assert.equal(cosineSimilarity(null, [1, 2]), 0);
});

test('embedText returns null cleanly in Zero-Key Mode', async () => {
  const v = await embedText('banjir grogol', { apiKey: '' });
  assert.equal(v, null);
});

test('retrieveContext skips chitchat with 0 embed calls and filters off-topic queries', async () => {
  let embedCalls = 0;
  const mockEmbed = async () => {
    embedCalls++;
    return [1, 0, 0, 0];
  };

  const skipped = await retrieveContext('Halo makasih', { embedFn: mockEmbed });
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.mode, 'skipped');
  assert.equal(embedCalls, 0);

  const offTopic = await retrieveContext('Resep nasi goreng kampung enak untuk sarapan', {
    skipVector: true,
  });
  assert.equal(offTopic.skipped, false);
  assert.equal(offTopic.results.length, 0);
  assert.equal(formatRagContextForPrompt(offTopic), '');
});

test('retrieveContext performs Hybrid vector + BM25 fusion and automatic BM25 fallback', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jaksafe-rag-'));
  const tmpIndex = path.join(tmpDir, 'rag_index.json');
  const chunks = buildRagCorpus({ includeCameras: false });

  // Synthetic 4D vectors: corridor-mampang-kuningan points to [1,0,0,0], scoring guide to [0,1,0,0]
  const vectors = chunks.map((c) => {
    if (c.id === 'corridor-mampang-kuningan') return [1, 0, 0, 0];
    if (c.id === 'guide-scoring-formula') return [0, 1, 0, 0];
    return [0, 0, 1, 0];
  });

  fs.writeFileSync(
    tmpIndex,
    JSON.stringify({
      version: 1,
      model: 'test-embedding',
      outputDimensionality: 4,
      embeddedAt: new Date().toISOString(),
      chunks,
      vectors,
    })
  );

  try {
    resetRagCache();
    const stats = getRagStats({ indexPath: tmpIndex });
    assert.equal(stats.hasVectors, true);
    assert.equal(stats.totalChunks, chunks.length);

    // Hybrid mode: semantic query hits mampang-kuningan even with indirect phrasing
    const hybrid = await retrieveContext('Apakah underpass Kuningan Mampang sering tergenang?', {
      indexPath: tmpIndex,
      topK: 3,
      embedFn: async () => [0.98, 0.05, 0.0, 0.0],
    });
    assert.equal(hybrid.mode, 'hybrid');
    assert.equal(hybrid.results[0].id, 'corridor-mampang-kuningan');
    assert.ok(hybrid.citations[0].metadata.cameraId);

    const promptBlock = formatRagContextForPrompt(hybrid);
    assert.ok(promptBlock.includes('[JAKSAFE_KNOWLEDGE_BASE_CONTEXT]'));
    assert.ok(promptBlock.includes('cameraId='));

    // Automatic BM25 fallback when embedFn fails
    const fallback = await retrieveContext('Bagaimana rumus skor risiko 0-100 dan Health Profile?', {
      indexPath: tmpIndex,
      topK: 3,
      embedFn: async () => {
        throw new Error('quota exceeded');
      },
    });
    assert.equal(fallback.mode, 'bm25-fallback');
    assert.equal(fallback.results[0].id, 'guide-scoring-formula');

    // Source type filter
    const onlyCorridors = await retrieveContext('banjir jakarta', {
      indexPath: tmpIndex,
      sourceTypes: ['corridor'],
      skipVector: true,
    });
    assert.ok(onlyCorridors.results.length > 0);
    assert.ok(onlyCorridors.results.every((r) => r.sourceType === 'corridor'));
  } finally {
    resetRagCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
