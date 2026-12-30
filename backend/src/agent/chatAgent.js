// Ask JakSafe Conversational Agent (Ask Maps style)
// Combines:
// 1. Hybrid RAG (Query Gate + Gemini Embeddings + BM25 fallback + source citations)
// 2. On-demand Gemini Function Calling for Live Telemetry & Map Actions:
//    - fly_to_location (focus Cesium camera & drop highlight pin)
//    - plan_route (run multi-criteria navigation agent & draw polyline + risk score)
//    - open_nearest_cctv (find healthy camera, open live popup, optional Gemini Vision)
//    - get_live_weather_and_hazards (live BMKG/Open-Meteo weather + active flood alerts)
// 3. Dynamic follow-up suggestion chips & Zero-Key deterministic fallback.

import { GoogleGenerativeAI, SchemaType } from '@google/generative-ai';
import { retrieveContext, formatRagContextForPrompt } from '../rag/retriever.js';
import { runNavigationAgent } from './reactAgent.js';
import { getCameraById, findNearest, loadCatalog, publicView } from '../services/cctvCatalog.js';
import { sortCandidatesByHealth } from '../services/cctvHealthService.js';
import { fetchFrame } from '../services/cctvFrame.js';
import { analyzeRoadImage } from '../services/geminiVision.js';
import { getHybridWeather } from '../services/weatherService.js';
import { getActiveHazardAlerts, MONITORED_CORRIDORS } from '../services/hazardAlertService.js';

const DEFAULT_MODEL = process.env.GEMINI_REASONING_MODEL || 'gemini-3.5-flash-lite';
const FALLBACK_MODELS = Array.from(
  new Set([DEFAULT_MODEL, 'gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-flash-latest'])
);
const MAX_CHAT_STEPS = 4;
const MAX_TOTAL_TOOL_CALLS = 3;
const MAX_EXPENSIVE_TOOL_CALLS = {
  plan_route: 1,
  open_nearest_cctv: 1,
};

// Compact high-hit Jakarta landmarks & corridors for fast 0ms coordinate resolution
const QUICK_PLACES = [
  ...MONITORED_CORRIDORS.map((c) => ({
    name: c.corridor,
    lat: c.lat,
    lon: c.lon,
    cameraId: c.cameraId,
    keywords: `${c.id} ${c.corridor} ${c.region}`.toLowerCase(),
  })),
  { name: 'Monumen Nasional (Monas)', lat: -6.1754, lon: 106.8272, keywords: 'monas gambir medan merdeka' },
  { name: 'Bundaran HI', lat: -6.1944, lon: 106.8230, keywords: 'bundaran hi thamrin grand indonesia plaza indonesia' },
  { name: 'Pasar Tanah Abang', lat: -6.1887, lon: 106.8117, keywords: 'tanah abang pasar tanah abang stasiun tanah abang' },
  { name: 'Blok M Plaza & M Bloc', lat: -6.2441, lon: 106.7995, keywords: 'blok m melawai kebayoran baru' },
  { name: 'SCBD & Pacific Place', lat: -6.2243, lon: 106.8097, keywords: 'scbd sudirman pacific place senayan' },
  { name: 'Stasiun Sudirman & Dukuh Atas', lat: -6.2024, lon: 106.8232, keywords: 'stasiun sudirman dukuh atas bni city' },
  { name: 'Stasiun Gambir', lat: -6.1767, lon: 106.8306, keywords: 'stasiun gambir' },
  { name: 'Stasiun Manggarai', lat: -6.2099, lon: 106.8502, keywords: 'stasiun manggarai tebet' },
  { name: 'Kota Kasablanka (Kokas)', lat: -6.2241, lon: 106.8422, keywords: 'kota kasablanka kokas casablanca tebet' },
  { name: 'Pondok Indah Mall (PIM)', lat: -6.2655, lon: 106.7844, keywords: 'pondok indah pim' },
  { name: 'Central Park & Grogol', lat: -6.1774, lon: 106.7907, keywords: 'central park taman anggrek grogol' },
  { name: 'Universitas Indonesia (Depok)', lat: -6.3606, lon: 106.8272, keywords: 'ui universitas indonesia depok ftui' },
  { name: 'Bandara Soekarno-Hatta (CGK)', lat: -6.1256, lon: 106.6559, keywords: 'bandara soetta soekarno hatta cgk cengkareng' },
  { name: 'Kelapa Gading', lat: -6.1573, lon: 106.9082, keywords: 'kelapa gading mkg moi sunter' },
  { name: 'Kemang', lat: -6.2607, lon: 106.8137, keywords: 'kemang antasari mampang' },
  { name: 'Kota Tua Jakarta', lat: -6.1352, lon: 106.8133, keywords: 'kota tua fatahillah beos' },
];

export const CHAT_STARTER_CARDS = [
  {
    id: 'starter-help',
    title: 'What can Ask JakSafe help me with today?',
    prompt: 'Apa saja yang bisa dibantu oleh Ask JakSafe hari ini?',
    badge: 'Guide',
  },
  {
    id: 'starter-flood-corridors',
    title: 'Which Jakarta corridors are flood-prone?',
    prompt: 'Koridor mana saja di Jakarta yang rawan banjir atau genangan?',
    badge: 'RAG',
  },
  {
    id: 'starter-route-motor',
    title: 'Safest motorbike route Tanah Abang to Blok M',
    prompt: 'Carikan rute motor teraman dari Pasar Tanah Abang ke Blok M sekarang',
    badge: 'Map Action',
  },
  {
    id: 'starter-cctv-grogol',
    title: 'Check live CCTV & road condition near Grogol',
    prompt: 'Buka CCTV terdekat di Simpang Grogol dan cek kondisi jalannya sekarang',
    badge: 'Live Vision',
  },
  {
    id: 'starter-risk-score',
    title: 'How does the 0-100 Risk Score work?',
    prompt: 'Bagaimana cara kerja skor risiko 0-100 dan Health Sensitivity Profile di JakSafe?',
    badge: 'RAG',
  },
  {
    id: 'starter-fly-semanggi',
    title: 'Focus map on Simpang Semanggi',
    prompt: 'Arahkan peta ke Simpang Semanggi dan cek cuaca sekarang',
    badge: 'Map Action',
  },
];

const GENERIC_PLACE_WORDS = new Set([
  'jl', 'jln', 'jalan', 'raya', 'no', 'nomor', 'blok', 'gg', 'gang', 'rt', 'rw',
  'stasiun', 'st', 'pasar', 'simpang', 'bundaran', 'tol', 'mall', 'mal', 'plaza',
  'kota', 'jakarta', 'dki', 'taman', 'kawasan', 'koridor', 'akses',
  'mrt', 'lrt', 'krl', 'jend', 'jenderal', 'letjen', 'prof', 'dr', 'kh', 'mh', 'hr', 'mt', 'tb',
  'bandara', 'kampus', 'universitas', 'indonesia', 'dan', 'di', 'ke', 'dari',
]);

export function resolvePlaceText(query) {
  const q = String(query || '').toLowerCase().trim();
  if (!q) return null;

  // Specific street addresses with house/unit numbers (e.g. "Jl. Gunuk Raya No. 8")
  // must bypass the coarse landmark gazetteer and use full geocoding.
  if (/\b(?:no\.?|nomor|rt|rw|kav\.?|kavling)\s*\d+/i.test(q)) {
    return null;
  }

  // Exact phrase match on known landmark names/keywords (e.g. "Blok M", "Bundaran HI")
  if (q.length >= 5) {
    for (const p of QUICK_PLACES) {
      const hay = `${p.name.toLowerCase()} ${p.keywords}`;
      if (hay.includes(q)) return p;
    }
  }

  const allWords = q.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length >= 2);
  const specificWords = allWords.filter((w) => !GENERIC_PLACE_WORDS.has(w) && !/^\d+$/.test(w));
  if (specificWords.length === 0) return null;

  let best = null;
  let bestScore = 0;

  for (const p of QUICK_PLACES) {
    const hay = `${p.name.toLowerCase()} ${p.keywords}`;
    const hayWords = new Set(hay.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/));

    let hits = 0;
    for (const w of specificWords) {
      if (hayWords.has(w)) hits++;
    }
    const score = hits / specificWords.length;
    if (hits >= specificWords.length && score > bestScore) {
      bestScore = score;
      best = p;
    }
  }
  return bestScore >= 1.0 ? best : null;
}

async function queryNominatim(q) {
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=id&viewbox=106.45,-6.05,107.15,-6.65&q=${encodeURIComponent(q)}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3500);
    const resp = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'JakSafe-AskMaps/1.0' },
    }).finally(() => clearTimeout(timer));
    if (!resp.ok) return null;
    const rows = await resp.json();
    if (Array.isArray(rows) && rows[0]) {
      return {
        name: rows[0].display_name?.split(',').slice(0, 2).join(', ') || q,
        lat: Number(rows[0].lat),
        lon: Number(rows[0].lon),
      };
    }
  } catch {
    return null;
  }
  return null;
}

async function queryPhoton(q) {
  try {
    const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&lat=-6.2088&lon=106.8456&limit=1`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3500);
    const resp = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'JakSafe-AskMaps/1.0' },
    }).finally(() => clearTimeout(timer));
    if (!resp.ok) return null;
    const data = await resp.json();
    const feat = data?.features?.[0];
    if (feat?.geometry?.coordinates?.length >= 2) {
      const [lon, lat] = feat.geometry.coordinates;
      if (lat >= -7.0 && lat <= -5.7 && lon >= 106.2 && lon <= 107.5) {
        const props = feat.properties || {};
        const label = [props.name || props.street, props.district || props.city]
          .filter(Boolean)
          .join(', ') || q;
        return { name: label, lat: Number(lat), lon: Number(lon) };
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function resolvePlaceWithFallback(query) {
  const local = resolvePlaceText(query);
  if (local) return local;

  const raw = String(query || '').trim();
  const strippedNo = raw.replace(/\b(?:no\.?|nomor)\s*[a-z0-9/-]+/gi, '').replace(/\s+/g, ' ').trim();
  const candidates = Array.from(new Set([`${raw}, Jakarta`, raw, strippedNo ? `${strippedNo}, Jakarta` : ''].filter(Boolean)));

  for (const cand of candidates) {
    const [nom, pho] = await Promise.all([queryNominatim(cand), queryPhoton(cand)]);
    if (nom) return { ...nom, name: raw };
    if (pho) return { ...pho, name: raw };
  }
  return null;
}

export const CHAT_TOOL_DECLARATIONS = [
  {
    name: 'fly_to_location',
    description:
      'Focus the interactive CesiumJS map camera on a specific Jakarta/Jabodetabek location or corridor and drop a highlight pin. Call ONLY when the user explicitly asks to show, locate, or focus on a place on the map.',
    parameters: {
      type: SchemaType.OBJECT,
      properties: {
        query: { type: SchemaType.STRING, description: 'Place or corridor name in Greater Jakarta (e.g. "Simpang Semanggi", "Grogol")' },
        lat: { type: SchemaType.NUMBER, description: 'Optional latitude if known from knowledge context' },
        lon: { type: SchemaType.NUMBER, description: 'Optional longitude if known from knowledge context' },
        label: { type: SchemaType.STRING, description: 'Short display label for the map pin' },
      },
      required: ['query'],
    },
  },
  {
    name: 'plan_route',
    description:
      'Compute a real-time multi-criteria safe route (OSRM + TomTom + Open-Meteo PM2.5 + CCTV Vision + 0-100 Risk Score) and draw the route polyline directly on the map. Call ONLY when the user asks to plan, find, or recommend a route from an origin to a destination.',
    parameters: {
      type: SchemaType.OBJECT,
      properties: {
        origin: { type: SchemaType.STRING, description: 'Origin location name (e.g. "Pasar Tanah Abang")' },
        destination: { type: SchemaType.STRING, description: 'Destination location name (e.g. "Blok M")' },
        profile: {
          type: SchemaType.STRING,
          enum: ['car', 'motor', 'bike', 'foot'],
          description: 'Travel mode: car, motor, bike, or foot (default: motor for Jakarta commuters if motorbike mentioned, else car)',
        },
      },
      required: ['origin', 'destination'],
    },
  },
  {
    name: 'open_nearest_cctv',
    description:
      'Find a verified healthy public CCTV camera by cameraId or near a Jakarta location, open its live video/snapshot popup on the map, and optionally analyze the road snapshot with Gemini Vision for flooding and traffic. Call ONLY when the user asks to see CCTV, check live road/flood conditions via camera, or visually inspect a corridor.',
    parameters: {
      type: SchemaType.OBJECT,
      properties: {
        query: { type: SchemaType.STRING, description: 'Location or corridor name near desired CCTV' },
        cameraId: { type: SchemaType.STRING, description: 'Exact cameraId if available from [JAKSAFE_KNOWLEDGE_BASE_CONTEXT]' },
        lat: { type: SchemaType.NUMBER, description: 'Optional latitude' },
        lon: { type: SchemaType.NUMBER, description: 'Optional longitude' },
        runVision: { type: SchemaType.BOOLEAN, description: 'Whether to run Gemini Vision flood/traffic check on the snapshot (default true)' },
      },
    },
  },
  {
    name: 'get_live_weather_and_hazards',
    description:
      'Fetch live BMKG/Open-Meteo weather and current Jakarta flood corridor hazard alerts without moving the map. Use when user asks about current rain, weather, or active flood alerts.',
    parameters: {
      type: SchemaType.OBJECT,
      properties: {
        query: { type: SchemaType.STRING, description: 'Optional Jakarta area name (default central Jakarta)' },
      },
    },
  },
];

const CHAT_SYSTEM_INSTRUCTION = `You are "Ask JakSafe", an AI urban navigation assistant for Greater Jakarta built into the JakSafe 3D/2D map platform.

Rules:
1. Reply in the same language as the user (Bahasa Indonesia or English). Keep answers clear, direct, and practical (2 to 5 concise sentences or brief bullet points).
2. Do NOT call map action tools (fly_to_location, plan_route, open_nearest_cctv) for greetings, general explanations, FAQ questions, or conceptual questions like "how does risk score work?" or "is Kuningan usually flood-prone?". Answer those directly using [JAKSAFE_KNOWLEDGE_BASE_CONTEXT] when present.
3. Call live tools ONLY when the user explicitly requests live conditions, routing from A to B, locating a spot on the map, or opening a CCTV camera.
4. Never fabricate camera IDs, stream URLs, or risk scores. When citing facts from [JAKSAFE_KNOWLEDGE_BASE_CONTEXT], you may refer to the source naturally.
5. Privacy invariant: never identify people, faces, or license plates.`;

function buildFollowups({ message, ragResult, actions }) {
  const suggestions = [];
  const usedTypes = new Set(actions.map((a) => a.type));

  // If RAG surfaced a corridor with a camera and user hasn't opened CCTV yet, offer it!
  const corridorHit = ragResult?.results?.find((r) => r.sourceType === 'corridor' && r.metadata?.cameraId);
  if (corridorHit && !usedTypes.has('open_nearest_cctv')) {
    const shortName = corridorHit.metadata.corridor.split('—')[0].trim();
    suggestions.push({
      label: `Check live CCTV: ${shortName}`,
      prompt: `Buka CCTV terdekat di ${shortName} dan cek kondisi jalannya sekarang`,
    });
  }
  if (corridorHit && !usedTypes.has('fly_to_location') && !usedTypes.has('plan_route')) {
    const shortName = corridorHit.metadata.corridor.split('—')[0].trim();
    suggestions.push({
      label: `Focus map on ${shortName}`,
      prompt: `Arahkan peta ke ${shortName}`,
    });
  }

  if (usedTypes.has('plan_route')) {
    suggestions.push({
      label: 'Explain 0-100 Risk Score',
      prompt: 'Bagaimana cara kerja skor risiko 0-100 di JakSafe?',
    });
    suggestions.push({
      label: 'Check PM2.5 safety tips',
      prompt: 'Apa saran keselamatan polusi udara PM2.5 untuk komuter motor?',
    });
  } else if (usedTypes.has('open_nearest_cctv')) {
    suggestions.push({
      label: 'Check active flood alerts',
      prompt: 'Bagaimana cuaca dan peringatan banjir Jakarta saat ini?',
    });
  }

  if (suggestions.length < 2) {
    const lower = String(message || '').toLowerCase();
    if (!lower.includes('banjir') && !lower.includes('flood')) {
      suggestions.push({
        label: 'Flood-prone corridors',
        prompt: 'Koridor mana saja di Jakarta yang rawan banjir atau genangan?',
      });
    }
    if (!usedTypes.has('plan_route')) {
      suggestions.push({
        label: 'Plan safe motorbike route',
        prompt: 'Carikan rute motor teraman dari Pasar Tanah Abang ke Blok M sekarang',
      });
    }
  }

  return suggestions.slice(0, 3);
}

async function executeChatTool(call, { user, onEvent, actions }) {
  const args = call.args || {};

  if (call.name === 'fly_to_location') {
    onEvent?.('status', { text: `Locating ${args.query || args.label || 'area'} on map...` });
    let lat = Number.isFinite(Number(args.lat)) ? Number(args.lat) : null;
    let lon = Number.isFinite(Number(args.lon)) ? Number(args.lon) : null;
    let label = args.label || args.query || 'Selected Location';

    if (lat === null || lon === null) {
      const resolved = await resolvePlaceWithFallback(args.query || label);
      if (!resolved) {
        return { ok: false, error: `Could not locate "${args.query}" in Greater Jakarta.` };
      }
      lat = resolved.lat;
      lon = resolved.lon;
      label = args.label || resolved.name;
    }

    const action = {
      type: 'fly_to_location',
      label: `Focus: ${label}`,
      lat,
      lon,
      height: 1800,
    };
    actions.push(action);
    onEvent?.('action', action);
    return { ok: true, lat, lon, label };
  }

  if (call.name === 'plan_route') {
    const profile = ['car', 'motor', 'bike', 'foot'].includes(args.profile) ? args.profile : 'car';
    onEvent?.('status', { text: `Computing safe ${profile} route (${args.origin} -> ${args.destination})...` });
    const orig = await resolvePlaceWithFallback(args.origin);
    const dest = await resolvePlaceWithFallback(args.destination);
    if (!orig || !dest) {
      return {
        ok: false,
        error: `Could not resolve ${!orig ? `origin "${args.origin}"` : `destination "${args.destination}"`}.`,
      };
    }

    const navRes = await runNavigationAgent({
      origin: { lat: orig.lat, lon: orig.lon, label: orig.name },
      destination: { lat: dest.lat, lon: dest.lon, label: dest.name },
      profile,
      preferences: {
        healthSensitive: Boolean(user?.healthProfile?.respiratorySensitive || user?.healthProfile?.enabled),
      },
    });

    const action = {
      type: 'plan_route',
      label: `Show Route: ${orig.name} -> ${dest.name}`,
      originLabel: orig.name,
      destinationLabel: dest.name,
      origin: { lat: orig.lat, lon: orig.lon, label: orig.name },
      destination: { lat: dest.lat, lon: dest.lon, label: dest.name },
      profile,
      navigationResult: navRes,
    };
    actions.push(action);
    onEvent?.('action', action);

    return {
      ok: true,
      origin: orig.name,
      destination: dest.name,
      profile,
      totalScore: navRes?.score?.totalScore ?? null,
      label: navRes?.score?.label ?? null,
      distanceM: navRes?.route?.distanceM ?? null,
      durationS: navRes?.route?.durationS ?? null,
      pm25: navRes?.air?.worstPm25 ?? navRes?.air?.pm25 ?? null,
      delayPercent: navRes?.traffic?.delayPercent ?? null,
      reason: navRes?.reason ?? null,
    };
  }

  if (call.name === 'open_nearest_cctv') {
    onEvent?.('status', { text: `Finding nearest healthy CCTV near ${args.query || args.cameraId || 'area'}...` });
    let cam = null;
    if (args.cameraId) {
      cam = getCameraById(args.cameraId);
    }
    if (!cam) {
      let lat = Number.isFinite(Number(args.lat)) ? Number(args.lat) : null;
      let lon = Number.isFinite(Number(args.lon)) ? Number(args.lon) : null;
      if ((lat === null || lon === null) && args.query) {
        const resolved = await resolvePlaceWithFallback(args.query);
        if (resolved) {
          lat = resolved.lat;
          lon = resolved.lon;
          if (resolved.cameraId) cam = getCameraById(resolved.cameraId);
        }
      }
      if (!cam && lat !== null && lon !== null) {
        const near = findNearest(lat, lon, { radiusM: 3500, limit: 6 }).map((x) => x.camera);
        const sorted = sortCandidatesByHealth(near);
        cam = sorted[0] || null;
      }
      if (!cam && args.query) {
        const q = String(args.query).toLowerCase();
        cam = loadCatalog({ includeDisabled: false }).find((c) => c.name.toLowerCase().includes(q)) || null;
      }
    }

    if (!cam) {
      return { ok: false, error: `No active CCTV camera found near "${args.query || args.cameraId}".` };
    }

    const safeCam = publicView(cam);
    let visionAnalysis = null;
    if (args.runVision !== false) {
      onEvent?.('status', { text: `Inspecting snapshot from ${safeCam.name} with Gemini Vision...` });
      try {
        const snap = await fetchFrame(cam);
        if (snap?.buffer) {
          visionAnalysis = await analyzeRoadImage({
            base64: snap.buffer.toString('base64'),
            mimeType: snap.contentType || 'image/jpeg',
            context: `Camera: ${safeCam.name} (${safeCam.city || 'Jakarta'})`,
            cacheKey: `chat:${cam.id}`,
          });
        }
      } catch {
        visionAnalysis = null;
      }
    }

    const action = {
      type: 'open_nearest_cctv',
      label: `Open CCTV: ${safeCam.name}`,
      lat: safeCam.lat,
      lon: safeCam.lon,
      camera: safeCam,
      visionAnalysis,
    };
    actions.push(action);
    onEvent?.('action', action);

    return {
      ok: true,
      camera: safeCam,
      visionAnalysis,
    };
  }

  if (call.name === 'get_live_weather_and_hazards') {
    onEvent?.('status', { text: 'Checking live BMKG weather & flood alerts...' });
    const loc = args.query ? (await resolvePlaceWithFallback(args.query)) : null;
    const lat = loc?.lat ?? -6.1865;
    const lon = loc?.lon ?? 106.8235;
    const [weather, hazards] = await Promise.all([
      getHybridWeather({ lat, lon }).catch(() => null),
      getActiveHazardAlerts().catch(() => ({ alerts: [] })),
    ]);
    return {
      ok: true,
      location: loc?.name || 'Jakarta Pusat',
      weather: weather
        ? {
          source: weather.source,
          area: weather.area,
          tempC: weather.tempC,
          condition: weather.condition,
          humidity: weather.humidity,
        }
        : null,
      activeAlerts: (hazards?.alerts || []).slice(0, 5).map((a) => ({
        corridor: a.corridor,
        severity: a.severity,
        summary: a.summary || a.riskNote,
      })),
    };
  }

  return { ok: false, error: `Unknown tool: ${call.name}` };
}

function buildZeroKeyReply({ message, ragResult }) {
  if (ragResult?.skipped) {
    return 'Halo! Saya Ask JakSafe. Anda bisa menanyakan koridor rawan banjir Jakarta, cara kerja skor risiko 0-100, membuka CCTV terdekat, atau meminta rute teraman antar lokasi di Jabodetabek.';
  }
  if (ragResult?.results?.length > 0) {
    const bullets = ragResult.results
      .slice(0, 3)
      .map((r, i) => `${i + 1}. **${r.title}** [S${i + 1}]: ${r.content}`)
      .join('\n\n');
    return `Berikut informasi relevan dari basis pengetahuan JakSafe (mode fallback tanpa Gemini API key):\n\n${bullets}`;
  }
  return `Saya menerima pertanyaan Anda ("${String(message).slice(0, 80)}"), namun Gemini API key belum aktif dan belum ada kecocokan langsung di basis pengetahuan lokal JakSafe. Coba tanyakan tentang koridor banjir Jakarta, skor risiko 0-100, atau kamera CCTV di sekitar lokasi tertentu.`;
}

function emitTextInChunks(text, onEvent) {
  if (!onEvent || !text) return;
  const words = text.split(/(\s+)/);
  let buf = '';
  for (const w of words) {
    buf += w;
    if (buf.length >= 24) {
      onEvent('delta', { text: buf });
      buf = '';
    }
  }
  if (buf) onEvent('delta', { text: buf });
}

/**
 * Main Ask JakSafe conversational orchestrator.
 */
export async function runAskJakSafeChat({
  message,
  history = [],
  user = null,
  signal = null,
  onEvent = null,
  ragRetriever = retrieveContext,
  apiKey = process.env.GEMINI_API_KEY,
} = {}) {
  const cleanMsg = String(message || '').trim();
  if (!cleanMsg) {
    throw new Error('Pesan tidak boleh kosong.');
  }

  if (signal?.aborted) {
    return {
      reply: '',
      citations: [],
      actions: [],
      followups: [],
      ragMode: 'aborted',
      modelUsed: 'aborted',
    };
  }

  // 1. Hybrid RAG retrieval (protected by Query Gate + relevance threshold)
  onEvent?.('status', { text: 'Checking JakSafe knowledge base...' });
  const ragResult = await ragRetriever(cleanMsg, { topK: 4 });
  const citations = ragResult?.citations || [];
  if (citations.length > 0 && !signal?.aborted) {
    onEvent?.('citations', { citations, mode: ragResult.mode });
  }

  const actions = [];
  if (signal?.aborted) {
    return {
      reply: '',
      citations,
      actions,
      followups: [],
      ragMode: ragResult?.mode || 'aborted',
      modelUsed: 'aborted',
    };
  }
  const ragPromptBlock = formatRagContextForPrompt(ragResult);
  const hasKey = Boolean(apiKey && String(apiKey).trim());

  // Zero-Key deterministic fallback
  if (!hasKey) {
    const reply = buildZeroKeyReply({ message: cleanMsg, ragResult });
    emitTextInChunks(reply, onEvent);
    const followups = buildFollowups({ message: cleanMsg, ragResult, actions });
    onEvent?.('followups', { followups });
    return {
      reply,
      citations,
      actions,
      followups,
      ragMode: ragResult?.mode || 'skipped',
      modelUsed: 'zero-key-fallback',
    };
  }

  // Build Gemini conversation contents (last 8 turns max to keep context tight)
  const sanitizedHistory = (Array.isArray(history) ? history : [])
    .slice(-8)
    .filter((h) => h && (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string')
    .map((h) => ({
      role: h.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: h.content.slice(0, 1500) }],
    }));

  const userProfileNote = user?.healthProfile?.respiratorySensitive || user?.healthProfile?.enabled
    ? '\n[USER_CONTEXT] Signed-in Member with Health Sensitivity Profile ENABLED (prioritize low PM2.5 / air quality).'
    : '';
  const augmentedUserText = [ragPromptBlock, userProfileNote, `User message: ${cleanMsg}`]
    .filter(Boolean)
    .join('\n\n');

  const contents = [...sanitizedHistory, { role: 'user', parts: [{ text: augmentedUserText }] }];
  const genAI = new GoogleGenerativeAI(String(apiKey).trim());

  let finalReply = '';
  let modelUsed = FALLBACK_MODELS[0];

  async function callModelWithFallback(currContents) {
    let lastErr = null;
    for (const modelName of FALLBACK_MODELS) {
      try {
        const model = genAI.getGenerativeModel({
          model: modelName,
          systemInstruction: CHAT_SYSTEM_INSTRUCTION,
          tools: [{ functionDeclarations: CHAT_TOOL_DECLARATIONS }],
        });
        const result = await model.generateContent({ contents: currContents });
        modelUsed = modelName;
        return result.response;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('All Gemini models failed');
  }

  try {
    onEvent?.('status', { text: 'Thinking...' });
    let totalToolCalls = 0;
    const toolCounts = {};

    for (let step = 0; step < MAX_CHAT_STEPS; step++) {
      if (signal?.aborted) break;
      const response = await callModelWithFallback(contents);
      if (signal?.aborted) break;

      const calls = typeof response.functionCalls === 'function' ? response.functionCalls() : [];

      if (!calls || calls.length === 0) {
        finalReply = (typeof response.text === 'function' ? response.text() : '').trim();
        break;
      }

      // Append model's tool call turn
      const modelParts = response.candidates?.[0]?.content?.parts || [];
      contents.push({ role: 'model', parts: modelParts });

      // Execute requested tools within deterministic per-request budget
      const toolResponseParts = [];
      for (const call of calls) {
        if (signal?.aborted) break;
        const capForTool = MAX_EXPENSIVE_TOOL_CALLS[call.name];
        const usedForTool = toolCounts[call.name] || 0;

        if (
          totalToolCalls >= MAX_TOTAL_TOOL_CALLS
          || (capForTool !== undefined && usedForTool >= capForTool)
        ) {
          toolResponseParts.push({
            functionResponse: {
              name: call.name,
              response: { ok: false, error: 'Per-request tool execution limit reached.' },
            },
          });
          continue;
        }

        totalToolCalls++;
        toolCounts[call.name] = usedForTool + 1;
        const toolResult = await executeChatTool(call, { user, onEvent, actions });
        toolResponseParts.push({
          functionResponse: {
            name: call.name,
            response: toolResult,
          },
        });
      }
      if (signal?.aborted) break;
      contents.push({ role: 'user', parts: toolResponseParts });
      onEvent?.('status', { text: 'Synthesizing answer...' });
    }

    if (signal?.aborted) {
      return {
        reply: '',
        citations,
        actions,
        followups: [],
        ragMode: ragResult?.mode || 'aborted',
        modelUsed: 'aborted',
      };
    }

    if (!finalReply) {
      finalReply = buildZeroKeyReply({ message: cleanMsg, ragResult });
    }
  } catch {
    if (signal?.aborted) {
      return {
        reply: '',
        citations,
        actions,
        followups: [],
        ragMode: ragResult?.mode || 'aborted',
        modelUsed: 'aborted',
      };
    }
    finalReply = buildZeroKeyReply({ message: cleanMsg, ragResult });
    modelUsed = 'fallback-after-error';
  }

  emitTextInChunks(finalReply, onEvent);
  const followups = buildFollowups({ message: cleanMsg, ragResult, actions });
  onEvent?.('followups', { followups });

  return {
    reply: finalReply,
    citations,
    actions,
    followups,
    ragMode: ragResult?.mode || 'skipped',
    modelUsed,
  };
}
