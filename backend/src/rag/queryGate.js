// Fast zero-latency Query Gate to avoid unnecessary embedding API calls
// and RAG lookups for greetings, acknowledgments, or trivial chitchat.

import { tokenize } from './bm25.js';

const CHITCHAT_EXACT = new Set([
  'hi', 'hai', 'halo', 'hello', 'hey', 'hei', 'p', 'ping', 'test', 'tes',
  'pagi', 'siang', 'sore', 'malam', 'selamat pagi', 'selamat siang',
  'selamat sore', 'selamat malam', 'good morning', 'good afternoon', 'good evening',
  'ok', 'oke', 'okay', 'oky', 'sip', 'siap', 'noted', 'mantap', 'keren', 'nice',
  'thanks', 'thank you', 'thx', 'makasih', 'terima kasih', 'trims', 'makasi',
  'bye', 'dadah', 'sampai jumpa', 'ya', 'iya', 'tidak', 'nggak', 'gak', 'no', 'yes',
]);

const DOMAIN_HINTS = new Set([
  'cctv', 'kamera', 'banjir', 'genangan', 'flood', 'pm25', 'aqi', 'polusi', 'udara',
  'macet', 'traffic', 'rute', 'route', 'jalur', 'jalan', 'koridor', 'tol', 'underpass',
  'grogol', 'nurdin', 'cawang', 'melayu', 'panjaitan', 'kuningan', 'mampang',
  'semanggi', 'gatot', 'subroto', 'pancoran', 'slipi', 'parman', 'thamrin',
  'sudirman', 'priok', 'bogor', 'depok', 'tangerang', 'bekasi', 'jakarta',
  'jaksel', 'jakbar', 'jakpus', 'jaktim', 'jakut', 'bmkg', 'tomtom', 'osrm',
  'skor', 'score', 'risk', 'aman', 'safe', 'caution', 'hati', 'avoid', 'hindari',
  'health', 'sensitif', 'asma', 'masker', 'motor', 'mobil', 'sepeda', 'privasi',
  'wajah', 'plat', 'guardrail', 'confidence', 'jaksafe', 'guest', 'member', 'login',
  'provider', 'balitower', 'jasamarga', 'binamarga', 'hujan', 'cuaca', 'weather',
]);

/**
 * Decide whether a user message warrants running Hybrid RAG retrieval.
 * Returns { run: boolean, reason: string }.
 */
export function shouldRunRag(query) {
  const raw = String(query || '').trim();
  if (!raw) return { run: false, reason: 'empty' };

  const cleaned = raw.toLowerCase().replace(/[^\w\s.,]/g, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned.length < 3) return { run: false, reason: 'too_short' };
  if (CHITCHAT_EXACT.has(cleaned)) return { run: false, reason: 'chitchat' };

  const tokens = tokenize(cleaned, { expandAliases: true });
  if (tokens.length === 0) return { run: false, reason: 'no_meaningful_tokens' };

  // Short 1-2 word messages only trigger RAG if they contain a domain/location hint
  const wordCount = cleaned.split(' ').length;
  if (wordCount <= 2) {
    const hasDomainHint = tokens.some((t) => DOMAIN_HINTS.has(t));
    if (!hasDomainHint) {
      return { run: false, reason: 'short_non_domain' };
    }
  }

  return { run: true, reason: 'eligible' };
}
