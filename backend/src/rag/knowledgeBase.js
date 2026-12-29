// Curated semi-static domain knowledge for JakSafe Hybrid RAG.
// Covers scoring rules, ethical guardrails, PM2.5/flood safety guidance,
// and JakSafe feature FAQs (bilingual Indonesian + English keywords).

export const STATIC_KNOWLEDGE_CHUNKS = [
  {
    id: 'guide-scoring-formula',
    sourceType: 'guideline',
    title: 'JakSafe Multi-Criteria Risk Score (0-100) & Safety Categories',
    content:
      'JakSafe computes a deterministic 0 to 100 risk score for every route where lower values mean safer conditions. '
      + 'Default weights are 40% Travel Time (OSRM duration adjusted by TomTom delay percentage), 35% Air Pollution (worst PM2.5 point along the route, fallback US AQI), and 25% Road Condition (Gemini Vision flood severity plus TomTom heavy delay penalty). '
      + 'Safety categories: 0 to 29 is SAFE (AMAN: smooth traffic, clean air, no flooding), 30 to 59 is CAUTION (HATI-HATI: moderate pollution or slowdown), and 60 to 100 is AVOID (HINDARI: severe jam, heavy smog, flood, or road closure). '
      + 'When a signed-in user enables Health Sensitivity Profile (sensitif kesehatan / asma / pernapasan), weights automatically shift to 30% Travel Time, 50% Air Quality (AQI/PM2.5), and 20% Road Condition.',
    metadata: { topic: 'scoring', category: 'policy' },
  },
  {
    id: 'guide-ethical-guardrails',
    sourceType: 'guideline',
    title: 'JakSafe Ethical Visual Guardrail, Road Closure Override & Privacy Policy',
    content:
      'JakSafe enforces two strict safety guardrails in routeScorer.js. First, Hard Road Closure Override: any confirmed road closure flagged by TomTom immediately assigns Road Score 100 and a 60-minute travel floor so users are never routed into blocked roads. '
      + 'Second, Ethical Confidence Floor (0.4): if heavy rain, night glare, or blurry CCTV lenses cause Gemini Vision to return confidence below 0.40, Road Condition is floored at 45 (CAUTION / HATI-HATI) so unclear imagery never yields a false Safe recommendation. '
      + 'Privacy policy: JakSafe Gemini Vision strictly prohibits identifying people, faces, or vehicle license plates (plat nomor), and raw upstream CCTV stream URLs are never exposed to the browser (proxied server-side with SSRF URL guards).',
    metadata: { topic: 'guardrails-privacy', category: 'policy' },
  },
  {
    id: 'guide-pm25-commuter-safety',
    sourceType: 'guideline',
    title: 'Jakarta PM2.5 & Air Quality Commuter Protection Guide',
    content:
      'Panduan keselamatan polusi udara PM2.5 dan US AQI untuk komuter Jakarta. '
      + 'PM2.5 <= 12 ug/m3 (US AQI 0-50): Udara bersih/baik, aman untuk semua moda termasuk sepeda dan jalan kaki. '
      + 'PM2.5 12-35.4 ug/m3 (Moderate): Cukup aman bagi mayoritas komuter; kelompok sensitif disarankan membawa masker. '
      + 'PM2.5 35.5-55.4 ug/m3 (Unhealthy for Sensitive Groups): Pengendara motor, pesepeda, pejalan kaki, dan penderita asma/ISPA disarankan memakai masker medis/KN95/N95 dan mengaktifkan Health Sensitivity Profile di JakSafe. '
      + 'PM2.5 >= 55.5 hingga 150+ ug/m3 (Unhealthy / Very Unhealthy): Paparan tinggi di koridor padat; pengendara motor wajib memakai respirator KN95/N95 dengan visor tertutup, pengendara mobil disarankan mengaktifkan mode resirkulasi AC kabin (cabin air recirculation), dan hindari bersepeda atau berjalan kaki terlalu lama di jalur arteri.',
    metadata: { topic: 'air-quality-safety', category: 'safety' },
  },
  {
    id: 'guide-flood-rain-safety',
    sourceType: 'guideline',
    title: 'Jakarta Flood & Heavy Rain Commuter Safety Guidelines',
    content:
      'Panduan berkendara aman saat hujan deras dan genangan/banjir di Jakarta. '
      + 'Hindari menerobos underpass (seperti Underpass Kuningan-Mampang atau cekungan Grogol) dan jalur bantaran sungai (DAS Ciliwung seperti Kampung Melayu-Cawang) saat curah hujan tinggi karena air dapat naik mendadak. '
      + 'Untuk pengendara motor: genangan di atas 15-20 cm (setinggi knalpot atau filter udara) berisiko menyebabkan mogok (water hammer); pilih lajur tengah atau jalur layang (elevated) dan pantau CCTV terdekat sebelum melintas. '
      + 'Untuk mobil sedan/city car: hindari genangan di atas 25-30 cm (setengah roda). Jika visibilitas kamera CCTV rendah saat hujan deras, JakSafe menandai rute sebagai HATI-HATI (CAUTION) agar komuter tetap waspada.',
    metadata: { topic: 'flood-safety', category: 'safety' },
  },
  {
    id: 'faq-jaksafe-modes-accounts',
    sourceType: 'faq',
    title: 'JakSafe Travel Modes, Guest Access, and Member Account Features',
    content:
      'JakSafe mendukung empat moda perjalanan: Mobil (car), Motor (motor, menghindari jalan tol dan menerapkan kalibrasi durasi 0.85x untuk manuver perkotaan), Sepeda (bike), dan Jalan Kaki (foot), dengan hingga 3 alternatif rute dan panduan belokan (turn-by-turn steps). '
      + 'Pengguna Tamu (Guest) dapat langsung mencari rute, melihat skor risiko, memeriksa cuaca BMKG, lapisan PM2.5, dan menonton 360 live CCTV tanpa perlu login. '
      + 'Pengguna Member yang masuk via Email/Password (JWT) atau Google OAuth 2.0 mendapatkan fitur tambahan: Health Sensitivity Profile tersimpan, Saved Routes (rute tersimpan), Trip History (riwayat perjalanan), dan peringatan koridor banjir personal. '
      + 'Tampilan peta mendukung mode 3D isometric, 2D Map (lebih ringan untuk ponsel), dan Satellite, serta klik langsung di peta (Click-to-Pick) untuk memilih titik asal/tujuan.',
    metadata: { topic: 'features-faq', category: 'faq' },
  },
  {
    id: 'faq-data-sources-resilience',
    sourceType: 'faq',
    title: 'JakSafe Live Data Sources, Weather Failover, and Quota Governance',
    content:
      'JakSafe menggabungkan beberapa sumber data real-time: OSRM (OpenStreetMap) untuk geometri jalan dan rute alternatif, TomTom Traffic API untuk data kemacetan segmen dan penutupan jalan (dilindungi TomTom Budget Governor 2.400 req/hari dan cache tile agar tetap stabil), Open-Meteo untuk PM2.5 dan US AQI di titik sampel rute, 43 stasiun cuaca resmi BMKG ADM4 Jabodetabek dengan failover otomatis ke Open-Meteo Forecast, serta 360 kamera CCTV publik Jabodetabek dari 16 penyedia resmi yang dipantau berkala lewat Health Sweep.',
    metadata: { topic: 'data-sources', category: 'faq' },
  },
];
