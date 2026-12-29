import { verifyToken, getCurrentUser, AuthError } from '../services/authService.js';

/**
 * Middleware untuk rute yang mewajibkan pengguna terotentikasi.
 */
export async function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({
      ok: false,
      error: 'Akses ditolak. Token otentikasi (Bearer token) diperlukan.',
    });
  }

  const token = authHeader.substring(7).trim();
  if (!token) {
    return res.status(401).json({
      ok: false,
      error: 'Token otentikasi kosong.',
    });
  }

  try {
    const decoded = verifyToken(token);
    const user = await getCurrentUser(decoded.id);
    const tokenVer = Number(decoded.tokenVersion) || 0;
    const userVer = Number(user.tokenVersion) || 0;
    if (tokenVer !== userVer) {
      throw new AuthError('Sesi otentikasi telah berakhir atau dicabut. Silakan masuk kembali.', 401);
    }
    req.user = user;
    next();
  } catch (err) {
    const status = err instanceof AuthError ? err.status : 401;
    return res.status(status).json({
      ok: false,
      error: err.message || 'Sesi otentikasi tidak valid atau telah berakhir',
    });
  }
}

/**
 * Middleware otorisasi khusus administrator.
 * Wajib dipanggil setelah `requireAuth`.
 */
export function requireAdmin(req, res, next) {
  if (!req.user) {
    return res.status(401).json({
      ok: false,
      error: 'Otentikasi diperlukan untuk mengakses sumber daya admin.',
    });
  }
  if (req.user.role !== 'admin') {
    return res.status(403).json({
      ok: false,
      error: 'Akses ditolak. Diperlukan hak akses administrator.',
    });
  }
  return next();
}

/**
 * Middleware otentikasi opsional untuk endpoint yang mendukung Guest maupun Member
 * (seperti Ask JakSafe chat). Jika Bearer token valid, req.user terisi; jika tidak,
 * permintaan tetap lanjut sebagai Guest (req.user = null).
 */
export async function optionalAuth(req, _res, next) {
  req.user = null;
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return next();
  }
  const token = authHeader.substring(7).trim();
  if (!token) return next();

  try {
    const decoded = verifyToken(token);
    const user = await getCurrentUser(decoded.id);
    const tokenVer = Number(decoded.tokenVersion) || 0;
    const userVer = Number(user.tokenVersion) || 0;
    if (tokenVer === userVer) {
      req.user = user;
    }
  } catch {
    req.user = null;
  }
  return next();
}


