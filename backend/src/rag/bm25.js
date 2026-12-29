// Lightweight zero-dependency Okapi BM25 retriever with Indonesian + English
// tokenization and Jakarta urban-navigation alias expansion.

const STOPWORDS = new Set([
  // Indonesian
  'yang', 'dan', 'di', 'ke', 'dari', 'ini', 'itu', 'untuk', 'pada', 'dengan',
  'atau', 'adalah', 'sebagai', 'oleh', 'akan', 'juga', 'bisa', 'dapat', 'ada',
  'tidak', 'tak', 'saat', 'jika', 'bila', 'kalau', 'agar', 'supaya', 'saya',
  'aku', 'kamu', 'anda', 'kita', 'kami', 'mereka', 'nya', 'pun', 'lah', 'kah',
  'ya', 'apa', 'apakah', 'gimana', 'bagaimana', 'kenapa', 'mengapa', 'mana',
  'mau', 'ingin', 'tolong', 'dong', 'nih', 'sih', 'aja', 'saja', 'sudah', 'udah',
  // English
  'the', 'a', 'an', 'and', 'or', 'is', 'are', 'was', 'were', 'be', 'been',
  'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by', 'from', 'as', 'it', 'this',
  'that', 'these', 'those', 'can', 'could', 'should', 'would', 'will', 'do',
  'does', 'did', 'have', 'has', 'had', 'i', 'me', 'my', 'you', 'your', 'we',
  'our', 'what', 'how', 'why', 'where', 'when', 'which', 'please', 'about',
]);

const ALIAS_EXPANSIONS = {
  jl: ['jalan'],
  jln: ['jalan'],
  jaksel: ['jakarta', 'selatan'],
  jakbar: ['jakarta', 'barat'],
  jakpus: ['jakarta', 'pusat'],
  jaktim: ['jakarta', 'timur'],
  jakut: ['jakarta', 'utara'],
  jkt: ['jakarta'],
  jabodetabek: ['jakarta', 'bogor', 'depok', 'tangerang', 'bekasi'],
  macet: ['macet', 'kemacetan', 'padat', 'congestion', 'traffic'],
  banjir: ['banjir', 'genangan', 'flood', 'waterlogging'],
  genangan: ['genangan', 'banjir', 'flood'],
  polusi: ['polusi', 'pm25', 'aqi', 'udara', 'pollution'],
  udara: ['udara', 'pm25', 'aqi', 'air'],
  kamera: ['kamera', 'cctv'],
  cctv: ['cctv', 'kamera'],
  motor: ['motor', 'motorbike', 'sepeda'],
  mobil: ['mobil', 'car'],
  rute: ['rute', 'route', 'jalur'],
  skor: ['skor', 'score', 'risk'],
  aman: ['aman', 'safe'],
  hindari: ['hindari', 'avoid'],
  waspada: ['waspada', 'caution', 'hati'],
};

export function tokenize(text, { expandAliases = false } = {}) {
  const normalized = String(text || '')
    .toLowerCase()
    .replace(/pm\s*2[\.,]5/g, 'pm25')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

  if (!normalized) return [];

  const rawTokens = normalized.split(/\s+/);
  const out = [];
  for (const tok of rawTokens) {
    if (tok.length < 2 || STOPWORDS.has(tok)) continue;
    out.push(tok);
    if (expandAliases && ALIAS_EXPANSIONS[tok]) {
      for (const alias of ALIAS_EXPANSIONS[tok]) {
        if (alias !== tok) out.push(alias);
      }
    }
  }
  return out;
}

export class BM25Index {
  constructor(chunks, { k1 = 1.5, b = 0.75 } = {}) {
    this.k1 = k1;
    this.b = b;
    this.docs = [];
    this.df = new Map();
    this.totalLen = 0;

    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      const combined = `${c.title || ''} ${c.title || ''} ${c.content || ''}`;
      const tokens = tokenize(combined, { expandAliases: false });
      const tf = new Map();
      for (const t of tokens) {
        tf.set(t, (tf.get(t) || 0) + 1);
      }
      for (const t of tf.keys()) {
        this.df.set(t, (this.df.get(t) || 0) + 1);
      }
      this.totalLen += tokens.length;
      this.docs.push({ index: i, len: tokens.length, tf });
    }

    this.N = this.docs.length;
    this.avgdl = this.N > 0 ? this.totalLen / this.N : 1;
  }

  /** Returns { scores, matchedCounts, queryTokenCount } aligned by chunk index. */
  scoreWithCoverage(query) {
    const qTokens = Array.from(new Set(tokenize(query, { expandAliases: true })));
    const rawTokens = Array.from(new Set(tokenize(query, { expandAliases: false })));
    const scores = new Float64Array(this.N);
    const matchedCounts = new Uint16Array(this.N);
    if (qTokens.length === 0 || this.N === 0) {
      return { scores, matchedCounts, queryTokenCount: rawTokens.length };
    }

    for (const term of qTokens) {
      const df = this.df.get(term) || 0;
      if (df === 0) continue;
      const idf = Math.log(1 + (this.N - df + 0.5) / (df + 0.5));

      for (let i = 0; i < this.N; i++) {
        const doc = this.docs[i];
        const freq = doc.tf.get(term) || 0;
        if (freq === 0) continue;
        const denom = freq + this.k1 * (1 - this.b + this.b * (doc.len / this.avgdl));
        scores[i] += idf * ((freq * (this.k1 + 1)) / denom);
        matchedCounts[i] += 1;
      }
    }
    return { scores, matchedCounts, queryTokenCount: rawTokens.length };
  }

  /** Returns array of raw BM25 scores aligned by chunk index. */
  scoreAll(query) {
    return this.scoreWithCoverage(query).scores;
  }
}
