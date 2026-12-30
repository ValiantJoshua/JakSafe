// Admin AI-in-the-Loop Offline Camera Triage Service.
// Strictly follows the Human-in-the-Loop (HITL) safety invariant:
// - generateOfflineCameraTriageProposal() is 100% READ-ONLY (never mutates catalog).
// - executeApprovedTriageActions() runs ONLY the specific camera actions explicitly
//   approved by an authenticated Admin, and records an audit trail in ExecutionLog.

import { GoogleGenerativeAI, SchemaType } from '@google/generative-ai';
import {
  loadCatalog,
  getCameraById,
  adminView,
  setCameraEnabled,
} from './cctvCatalog.js';
import {
  attachHealth,
  checkCameraEndpoint,
  recordCameraHealth,
  getHealthSummary,
} from './cctvHealthService.js';
import { saveExecutionLog } from '../db/mongoClient.js';

const DEFAULT_MODEL = process.env.GEMINI_REASONING_MODEL || 'gemini-3.5-flash-lite';
const FALLBACK_MODELS = Array.from(
  new Set([DEFAULT_MODEL, 'gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-flash-latest'])
);

const HARD_DISABLE_PATTERNS = [
  /404/i,
  /403/i,
  /410/i,
  /svg/i,
  /placeholder/i,
  /blocked/i,
  /invalid/i,
  /enotfound/i,
];

function sanitizeReasonForPrompt(reason) {
  return String(reason || '')
    .replace(/[\r\n\t\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || null;
}

function classifyCameraDeterministic(cam) {
  const reasonText = String(cam.statusReason || '').trim();
  const isHardError = HARD_DISABLE_PATTERNS.some((re) => re.test(reasonText));

  if (cam.status === 'offline' && isHardError) {
    return {
      recommendedAction: 'disable',
      confidence: 0.9,
      reason: `Persistent/hard endpoint error (${reasonText || 'offline'}); recommend disabling to keep commuter routing clean.`,
    };
  }
  if (cam.status === 'offline') {
    return {
      recommendedAction: 'probe',
      confidence: 0.72,
      reason: `Transient offline signal (${reasonText || 'timeout/unreachable'}); recommend re-probing before disabling.`,
    };
  }
  return {
    recommendedAction: 'probe',
    confidence: 0.65,
    reason: 'Camera health has not been checked yet; recommend probing to verify stream availability.',
  };
}

/**
 * READ-ONLY: Analyze current CCTV fleet health and generate an ephemeral
 * AI triage proposal for human Admin review.
 */
export async function generateOfflineCameraTriageProposal({
  maxProposals = 20,
  includeUnknownIfNoneOffline = true,
  apiKey = process.env.GEMINI_API_KEY,
} = {}) {
  const activeCameras = loadCatalog({ includeDisabled: false });
  const withHealth = activeCameras.map((c) => attachHealth(adminView(c)));
  const summaryStats = getHealthSummary(activeCameras);

  let candidates = withHealth.filter((c) => c.status === 'offline');
  if (candidates.length === 0 && includeUnknownIfNoneOffline) {
    candidates = withHealth.filter((c) => c.status === 'unknown');
  }

  // Provider breakdown across problematic cameras
  const providerCounts = new Map();
  for (const c of candidates) {
    const prov = c.provider || 'Unknown Provider';
    providerCounts.set(prov, (providerCounts.get(prov) || 0) + 1);
  }
  const providerBreakdown = Array.from(providerCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([provider, count]) => ({ provider, count }));

  const sliced = candidates.slice(0, Math.max(1, Math.min(50, Number(maxProposals) || 20)));
  const proposals = sliced.map((cam) => {
    const det = classifyCameraDeterministic(cam);
    return {
      cameraId: cam.id,
      name: cam.name,
      city: cam.city || 'Jabodetabek',
      provider: cam.provider || 'Public Provider',
      status: cam.status,
      statusReason: cam.statusReason || null,
      latencyMs: cam.latencyMs ?? null,
      recommendedAction: det.recommendedAction,
      confidence: det.confidence,
      reason: det.reason,
    };
  });

  const disableCount = proposals.filter((p) => p.recommendedAction === 'disable').length;
  const probeCount = proposals.filter((p) => p.recommendedAction === 'probe').length;

  let executiveSummary = proposals.length === 0
    ? `All ${activeCameras.length} active cameras are currently online. No triage actions are needed.`
    : `Found ${candidates.length} problematic/unchecked active cameras across ${providerBreakdown.length} providers. `
      + `Proposed ${disableCount} disable action(s) for hard errors and ${probeCount} re-probe action(s) for transient/unchecked feeds. `
      + 'Review and approve individual cameras below before execution.';

  let mode = 'deterministic-fallback';
  let modelUsed = null;

  // Optionally enrich executive summary & triage notes via Gemini structured output
  if (proposals.length > 0 && apiKey && String(apiKey).trim()) {
    const genAI = new GoogleGenerativeAI(String(apiKey).trim());
    const promptPayload = {
      fleetSummary: {
        totalActive: activeCameras.length,
        online: summaryStats.online,
        offline: summaryStats.offline,
        unknown: summaryStats.unknown,
      },
      providerBreakdown,
      sampleCameras: proposals.slice(0, 12).map((p) => ({
        cameraId: p.cameraId,
        name: p.name,
        provider: p.provider,
        status: p.status,
        statusReason: sanitizeReasonForPrompt(p.statusReason),
        baselineAction: p.recommendedAction,
      })),
    };

    const schema = {
      type: SchemaType.OBJECT,
      properties: {
        executiveSummary: { type: SchemaType.STRING },
        overrides: {
          type: SchemaType.ARRAY,
          items: {
            type: SchemaType.OBJECT,
            properties: {
              cameraId: { type: SchemaType.STRING },
              recommendedAction: { type: SchemaType.STRING, enum: ['disable', 'probe'] },
              reason: { type: SchemaType.STRING },
            },
            required: ['cameraId', 'recommendedAction', 'reason'],
          },
        },
      },
      required: ['executiveSummary'],
    };

    for (const modelName of FALLBACK_MODELS) {
      try {
        const model = genAI.getGenerativeModel({
          model: modelName,
          generationConfig: {
            responseMimeType: 'application/json',
            responseSchema: schema,
            temperature: 0.2,
          },
        });
        const res = await model.generateContent(
          'You are an operations triage copilot for JakSafe (360 Jakarta CCTV fleet). '
          + 'Analyze these offline/unchecked cameras and return a concise 2-sentence executiveSummary (in English) '
          + 'highlighting the most affected providers and whether errors look transient (probe) or persistent (disable). '
          + 'Optionally refine individual camera reasons. Never invent camera IDs.\n'
          + JSON.stringify(promptPayload)
        );
        const parsed = JSON.parse(res.response.text());
        if (parsed?.executiveSummary) {
          executiveSummary = String(parsed.executiveSummary).trim();
        }
        if (Array.isArray(parsed?.overrides)) {
          const ovMap = new Map(parsed.overrides.map((o) => [o.cameraId, o]));
          for (const p of proposals) {
            const ov = ovMap.get(p.cameraId);
            if (ov && (ov.recommendedAction === 'disable' || ov.recommendedAction === 'probe')) {
              p.recommendedAction = ov.recommendedAction;
              if (ov.reason) p.reason = String(ov.reason).slice(0, 220);
            }
          }
        }
        mode = 'gemini-ai-triage';
        modelUsed = modelName;
        break;
      } catch {
        // try next fallback model
      }
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    mode,
    modelUsed,
    readOnlyProposal: true,
    fleetSummary: summaryStats,
    totalCandidates: candidates.length,
    providerBreakdown,
    executiveSummary,
    proposals,
  };
}

/**
 * Execute ONLY the actions explicitly approved by a human Administrator,
 * and persist an auditable trace in ExecutionLog.
 */
export async function executeApprovedTriageActions({
  actions = [],
  adminEmail = 'admin',
  decisionNote = '',
} = {}) {
  if (!Array.isArray(actions) || actions.length === 0) {
    const err = new Error('Minimal satu aksi yang disetujui admin diperlukan.');
    err.status = 400;
    throw err;
  }
  if (actions.length > 50) {
    const err = new Error('Maksimal 50 aksi per batch eksekusi triage.');
    err.status = 400;
    throw err;
  }

  const results = [];
  let disabledCount = 0;
  let probedCount = 0;
  let failedCount = 0;

  for (const item of actions) {
    const cameraId = String(item?.cameraId || '').trim();
    const action = String(item?.action || '').trim().toLowerCase();

    if (!cameraId || (action !== 'disable' && action !== 'probe')) {
      results.push({ cameraId: cameraId || null, action, ok: false, error: 'Aksi tidak valid (harus disable atau probe).' });
      failedCount++;
      continue;
    }

    const cam = getCameraById(cameraId, { includeDisabled: true });
    if (!cam) {
      results.push({ cameraId, action, ok: false, error: 'Kamera tidak ditemukan.' });
      failedCount++;
      continue;
    }

    try {
      if (action === 'disable') {
        await setCameraEnabled(cameraId, false, { updatedBy: adminEmail });
        disabledCount++;
        results.push({ cameraId, name: cam.name, action: 'disable', ok: true, status: 'disabled' });
      } else {
        const probeRes = await checkCameraEndpoint(cam);
        recordCameraHealth(cameraId, probeRes);
        probedCount++;
        results.push({
          cameraId,
          name: cam.name,
          action: 'probe',
          ok: true,
          probeStatus: probeRes.status,
          latencyMs: probeRes.latencyMs ?? null,
          reason: probeRes.reason || null,
        });
      }
    } catch (e) {
      failedCount++;
      results.push({ cameraId, name: cam.name, action, ok: false, error: e?.message || 'Gagal mengeksekusi aksi.' });
    }
  }

  // Record audit trail asynchronously (never fails the admin action)
  saveExecutionLog({
    origin: { label: `Admin HITL Triage (${adminEmail})` },
    destination: { label: `${disabledCount} disabled, ${probedCount} probed` },
    profile: 'admin-triage',
    score: { totalScore: 0, label: 'ADMIN_HITL' },
    reason: decisionNote
      ? `Approved by ${adminEmail}: ${String(decisionNote).slice(0, 200)}`
      : `Approved by ${adminEmail}: executed ${disabledCount} disable and ${probedCount} probe actions.`,
    reasoning: results.slice(0, 12).map((r, i) => ({
      step: i + 1,
      action: `triage_${r.action}`,
      thought: `${r.cameraId}: ${r.ok ? (r.status || r.probeStatus || 'ok') : r.error}`,
      durationMs: r.latencyMs || 0,
    })),
    modelTelemetry: {
      modelUsed: 'admin-ai-triage-hitl',
      aiMode: 'admin-ai-triage-hitl',
      fallbackOccurred: false,
    },
  }).catch(() => {});

  return {
    executedAt: new Date().toISOString(),
    approvedBy: adminEmail,
    disabledCount,
    probedCount,
    failedCount,
    totalExecuted: disabledCount + probedCount,
    results,
  };
}
