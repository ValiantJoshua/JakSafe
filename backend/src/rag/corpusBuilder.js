// Builds the unified JakSafe RAG corpus from:
// 1. Static domain guidelines & FAQs (knowledgeBase.js)
// 2. 8 monitored Jakarta flood/bottleneck corridors (hazardAlertService.js)
// 3. 360 verified Greater Jakarta public CCTV cameras via publicView() (NEVER exposes raw URLs)

import { MONITORED_CORRIDORS } from '../services/hazardAlertService.js';
import { loadCatalog, publicView } from '../services/cctvCatalog.js';
import { STATIC_KNOWLEDGE_CHUNKS } from './knowledgeBase.js';

function buildCorridorChunks() {
  return MONITORED_CORRIDORS.map((c) => ({
    id: `corridor-${c.id}`,
    sourceType: 'corridor',
    title: `Koridor Rawan: ${c.corridor} (${c.region})`,
    content:
      `Koridor ${c.corridor} di wilayah ${c.region}. `
      + `Tingkat risiko banjir tinggi: ${c.highFloodRisk ? 'Ya (rawan genangan/banjir)' : 'Sedang (pantau kepadatan & hujan)'}. `
      + `Status dasar: ${c.baselineSeverity}. `
      + `Catatan risiko: ${c.riskNote} `
      + `Saran mitigasi: ${c.mitigation} `
      + `Kamera CCTV terverifikasi terdekat: ${c.cameraId}.`,
    metadata: {
      corridorId: c.id,
      corridor: c.corridor,
      region: c.region,
      cameraId: c.cameraId,
      lat: c.lat,
      lon: c.lon,
      highFloodRisk: Boolean(c.highFloodRisk),
      baselineSeverity: c.baselineSeverity,
    },
  }));
}

function buildCctvChunks() {
  const cameras = loadCatalog({ includeDisabled: false });
  const providerCounts = new Map();
  const cityCounts = new Map();
  const chunks = [];

  for (const raw of cameras) {
    const cam = publicView(raw);
    const provider = cam.provider || 'Public Provider';
    const city = cam.city || 'Jabodetabek';
    providerCounts.set(provider, (providerCounts.get(provider) || 0) + 1);
    cityCounts.set(city, (cityCounts.get(city) || 0) + 1);

    chunks.push({
      id: `cctv-${cam.id}`,
      sourceType: 'cctv',
      title: `CCTV: ${cam.name} (${city})`,
      content:
        `Kamera CCTV publik ${cam.name} berlokasi di ${city}, penyedia ${provider}. `
        + `ID kamera: ${cam.id}. Tipe feed: ${cam.hasLiveStream ? 'HLS live video stream dan snapshot' : 'snapshot gambar'}. `
        + `Koordinat peta: ${Number(cam.lat).toFixed(4)}, ${Number(cam.lon).toFixed(4)}.`,
      metadata: {
        cameraId: cam.id,
        name: cam.name,
        city,
        provider,
        lat: Number(cam.lat),
        lon: Number(cam.lon),
        hasLiveStream: Boolean(cam.hasLiveStream),
      },
    });
  }

  const providerSummary = Array.from(providerCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => `${name} (${count} kamera)`)
    .join(', ');

  const citySummary = Array.from(cityCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => `${name} (${count})`)
    .join(', ');

  chunks.unshift({
    id: 'cctv-catalog-overview',
    sourceType: 'cctv_summary',
    title: `Ringkasan Armada ${cameras.length} CCTV Publik Jabodetabek`,
    content:
      `JakSafe mengintegrasikan ${cameras.length} kamera CCTV publik aktif dari ${providerCounts.size} penyedia resmi di Jabodetabek. `
      + `Daftar penyedia CCTV: ${providerSummary}. `
      + `Sebaran wilayah: ${citySummary}. `
      + 'Seluruh akses gambar dan stream CCTV diproksi aman melalui server JakSafe tanpa mengekspos URL sumber mentah ke browser.',
    metadata: {
      totalCameras: cameras.length,
      providerCount: providerCounts.size,
    },
  });

  return chunks;
}

/**
 * Assemble all knowledge chunks for indexing or BM25 fallback.
 */
export function buildRagCorpus({ includeCameras = true } = {}) {
  const chunks = [
    ...STATIC_KNOWLEDGE_CHUNKS.map((c) => ({ ...c, metadata: { ...(c.metadata || {}) } })),
    ...buildCorridorChunks(),
  ];
  if (includeCameras) {
    chunks.push(...buildCctvChunks());
  }
  return chunks;
}
