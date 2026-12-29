/*
   Lapisan garis rute dan penanda titik Awal (A) / Tujuan (B) di atas peta CesiumJS.
   Desain skema warna diadopsi dari Waze / Google Maps:
   - Rute Terpilih (Selected Route): Garis tebal ungu tua pekat (Deep Royal Purple, #581C87).
   - Rute Alternatif (Other Options): Garis ramping pastel lavender terang (#C4B5FD),
     kontras tinggi dan langsung dapat dibedakan seketika dari rute utama.
   - Interaktif: Dapat diklik langsung di peta untuk berpindah pilihan rute.
*/

import * as Cesium from 'cesium';
import { getViewer, getMapViewMode, flyToCoordinates, getMobileCameraViewportOffset, getDesktopChatViewportOffset } from './cesiumViewer.js';
import { boundsOf } from '../utils/geo.js';
import { pitaDariSkor, kunciDariLabel } from '../domain/scoreLabels.js';
import { pilihRuteByIndex, susunDaftarPilihanRute } from '../ui/controllers/resultController.js';

/** @type {Cesium.CustomDataSource|null} */
let routeDataSource = null;
/** @type {Cesium.ScreenSpaceEventHandler|null} */
let routeClickHandler = null;

let pinOriginDataUrl = null;
let pinDestDataUrl = null;

/**
 * Membuat ikon Titik Awal (Origin) dengan bentuk jarum pin modern (teardrop pin):
 * Warna Bright Blue (#0284FF) solid dengan border putih tegas dan huruf "A" di tengah,
 * seragam secara geometris dengan Pin Titik Tujuan (B) dan Pin Peta Terpilih.
 * @returns {string} data URL PNG
 */
function buatPinTitikAwal() {
  if (pinOriginDataUrl) return pinOriginDataUrl;

  const width = 44;
  const height = 54;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  const cx = width / 2;
  const headCy = 18;
  const headR = 13.5;
  const tipY = 48;

  // 1. Bayangan kontak halus di bawah ujung pin
  ctx.beginPath();
  ctx.ellipse(cx, tipY + 1.5, 6.5, 2.2, 0, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(15, 23, 42, 0.28)';
  ctx.fill();

  // 2. Bentuk tetes jarum peta (teardrop pin) menghadap ke bawah
  ctx.beginPath();
  ctx.moveTo(cx, tipY);
  ctx.bezierCurveTo(cx - headR, tipY - 14, cx - headR, headCy, cx - headR, headCy);
  ctx.arc(cx, headCy, headR, Math.PI, 0, false);
  ctx.bezierCurveTo(cx + headR, headCy, cx + headR, tipY - 14, cx, tipY);
  ctx.closePath();

  // Warna biru solid tegas (var(--jk-blue-1))
  ctx.fillStyle = '#0284FF';
  ctx.fill();

  // Garis tepi putih tegas
  ctx.lineWidth = 2.2;
  ctx.strokeStyle = '#FFFFFF';
  ctx.stroke();

  // 3. Lingkaran putih di tengah kepala pin
  ctx.beginPath();
  ctx.arc(cx, headCy, 7.5, 0, Math.PI * 2);
  ctx.fillStyle = '#FFFFFF';
  ctx.fill();

  // 4. Huruf "A" penegas titik awal rute
  ctx.fillStyle = '#0A2E6B';
  ctx.font = '800 10.5px Manrope, -apple-system, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('A', cx, headCy + 0.6);

  pinOriginDataUrl = canvas.toDataURL('image/png');
  return pinOriginDataUrl;
}

/**
 * Membuat ikon Titik Tujuan (Destination) dengan bentuk jarum pin modern (teardrop pin):
 * Warna Carmine Red (#DC2626) solid dengan border putih tegas dan huruf "B" di tengah,
 * seragam secara geometris dengan Pin Titik Awal (A) dan Pin Peta Terpilih.
 * @returns {string} data URL PNG
 */
function buatPinTitikTujuan() {
  if (pinDestDataUrl) return pinDestDataUrl;

  const width = 44;
  const height = 54;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  const cx = width / 2;
  const headCy = 18;
  const headR = 13.5;
  const tipY = 48;

  // 1. Bayangan kontak halus di bawah ujung pin
  ctx.beginPath();
  ctx.ellipse(cx, tipY + 1.5, 6.5, 2.2, 0, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(15, 23, 42, 0.28)';
  ctx.fill();

  // 2. Bentuk tetes jarum peta (teardrop pin) menghadap ke bawah
  ctx.beginPath();
  ctx.moveTo(cx, tipY);
  ctx.bezierCurveTo(cx - headR, tipY - 14, cx - headR, headCy, cx - headR, headCy);
  ctx.arc(cx, headCy, headR, Math.PI, 0, false);
  ctx.bezierCurveTo(cx + headR, headCy, cx + headR, tipY - 14, cx, tipY);
  ctx.closePath();

  // Warna merah pekat solid (var(--st-hindari))
  ctx.fillStyle = '#DC2626';
  ctx.fill();

  // Garis tepi putih tegas
  ctx.lineWidth = 2.2;
  ctx.strokeStyle = '#FFFFFF';
  ctx.stroke();

  // 3. Lingkaran putih di tengah kepala pin
  ctx.beginPath();
  ctx.arc(cx, headCy, 7.5, 0, Math.PI * 2);
  ctx.fillStyle = '#FFFFFF';
  ctx.fill();

  // 4. Huruf "B" penegas titik tujuan rute
  ctx.fillStyle = '#DC2626';
  ctx.font = '800 10.5px Manrope, -apple-system, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('B', cx, headCy + 0.6);

  pinDestDataUrl = canvas.toDataURL('image/png');
  return pinDestDataUrl;
}

/** Mengonversi array geometri [[lon, lat], ...] menjadi Cartesian3[] dengan ketinggian sedikit di atas jalan. */
function geometryToCartesianArray(geometry, heightM = 16) {
  if (!Array.isArray(geometry)) return [];
  const coords = [];
  for (const pair of geometry) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const [lon, lat] = pair;
    if (Number.isFinite(lon) && Number.isFinite(lat)) {
      coords.push(Cesium.Cartesian3.fromDegrees(lon, lat, heightM));
    }
  }
  return coords;
}

/**
 * Menampilkan pratinjau pin Titik Awal (A) dan Tujuan (B) saat pengguna memilih lokasi,
 * serta mengarahkan kamera (hover/fly) ke titik yang dipilih.
 * @param {{lat:number, lon:number, nama:string}|null} asal
 * @param {{lat:number, lon:number, nama:string}|null} tujuan
 * @param {{fly?: boolean}} [opsi]
 */
export function previewEndpointsOnMap(asal, tujuan, { fly = false } = {}) {
  if (!routeDataSource) return;
  routeDataSource.entities.removeAll();

  const hasAsal = Boolean(asal && Number.isFinite(asal.lat) && Number.isFinite(asal.lon));
  const hasTujuan = Boolean(tujuan && Number.isFinite(tujuan.lat) && Number.isFinite(tujuan.lon));

  if (hasAsal) {
    routeDataSource.entities.add({
      id: 'route-pin-origin',
      position: Cesium.Cartesian3.fromDegrees(asal.lon, asal.lat, 0),
      billboard: {
        image: buatPinTitikAwal(),
        width: 36,
        height: 44,
        verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
        heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
      label: {
        text: `Origin · ${asal.nama}`,
        font: '700 11.5px Manrope, -apple-system, sans-serif',
        showBackground: true,
        backgroundColor: Cesium.Color.fromCssColorString('#FFFFFF').withAlpha(0.96),
        backgroundPadding: new Cesium.Cartesian2(9, 4),
        fillColor: Cesium.Color.fromCssColorString('#0A2E6B'),
        style: Cesium.LabelStyle.FILL,
        verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
        heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
        pixelOffset: new Cesium.Cartesian2(0, -48),
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
    });
  }

  if (hasTujuan) {
    routeDataSource.entities.add({
      id: 'route-pin-dest',
      position: Cesium.Cartesian3.fromDegrees(tujuan.lon, tujuan.lat, 0),
      billboard: {
        image: buatPinTitikTujuan(),
        width: 36,
        height: 44,
        verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
        heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
      label: {
        text: `Dest · ${tujuan.nama}`,
        font: '700 11.5px Manrope, -apple-system, sans-serif',
        showBackground: true,
        backgroundColor: Cesium.Color.fromCssColorString('#FFFFFF').withAlpha(0.96),
        backgroundPadding: new Cesium.Cartesian2(9, 4),
        fillColor: Cesium.Color.fromCssColorString('#DC2626'),
        style: Cesium.LabelStyle.FILL,
        verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
        heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
        pixelOffset: new Cesium.Cartesian2(0, -48),
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
    });
  }

  if (fly) {
    if (hasAsal && hasTujuan) {
      flyToRouteBounds([[asal.lon, asal.lat], [tujuan.lon, tujuan.lat]]);
    } else if (hasAsal) {
      // Zoom out ke ketinggian 2800m agar titik awal tidak terpotong dock layer bawah / navbar atas
      flyToCoordinates({ lon: asal.lon, lat: asal.lat, height: 2800, duration: 1.2 });
    } else if (hasTujuan) {
      // Zoom out ke ketinggian 2800m agar titik tujuan tidak terpotong dock layer bawah / navbar atas
      flyToCoordinates({ lon: tujuan.lon, lat: tujuan.lat, height: 2800, duration: 1.2 });
    }
  }

  getViewer()?.scene.requestRender();
}

/**
 * Mengarahkan kamera agar seluruh kotak pembatas rute masuk ke dalam layar.
 * @param {number[][]} geometry
 */
export function flyToRouteBounds(geometry) {
  const viewer = getViewer();
  if (!viewer || !Array.isArray(geometry) || geometry.length < 2) return;

  const b = boundsOf(geometry);
  if (!b) return;

  const centerLon = (b.minLon + b.maxLon) / 2;
  const centerLat = (b.minLat + b.maxLat) / 2;
  // Span minimum dan faktor zoom-out dinaikkan agar titik awal dan tujuan tidak tertutup
  // oleh navbar di bagian atas maupun dock layer (traffic, cctv, dll) di bagian bawah
  const spanDeg = Math.max(b.maxLon - b.minLon, b.maxLat - b.minLat, 0.028);
  const is3D = getMapViewMode() === '3d';

  const heightMultiplier = is3D ? 230000 : 210000;
  const baseHeight = Math.max(2800, Math.min(36000, spanDeg * heightMultiplier));
  const pitchDeg = is3D ? -38 : -89.9;
  const { heightScale: mobileScale } = getMobileCameraViewportOffset(baseHeight, { is3D, pitchDeg });
  const { heightScale: chatScale } = getDesktopChatViewportOffset(baseHeight, { is3D, latDeg: centerLat });
  const height = Math.min(48000, baseHeight * Math.max(mobileScale, chatScale));
  const { latOffsetDeg: mobileLatOffset } = getMobileCameraViewportOffset(height, { is3D, pitchDeg });
  const { lonOffsetDeg: chatLonOffset } = getDesktopChatViewportOffset(height, { is3D, latDeg: centerLat });
  const baseLatOffset = is3D ? (height / 111320) * 0.70 : 0;

  viewer.camera.flyTo({
    destination: Cesium.Cartesian3.fromDegrees(centerLon + chatLonOffset, centerLat - baseLatOffset - mobileLatOffset, height),
    orientation: {
      heading: 0,
      pitch: Cesium.Math.toRadians(pitchDeg),
      roll: 0,
    },
    duration: 1.35,
  });
}

/**
 * Menggambar hasil rute navigasi lengkap (rute utama, alternatif interaktif, pin A & B) dan mengarahkan kamera.
 * Skema warna ala Waze:
 * - Rute Utama: Deep Royal Purple (#581C87) tebal & solid.
 * - Rute Alternatif: Pastel Lavender (#C4B5FD) ramping & terang.
 *
 * @param {object|null} hasil
 */
export function renderRouteOnMap(hasil) {
  if (!routeDataSource) return;
  routeDataSource.entities.removeAll();

  if (!hasil || !hasil.route || !Array.isArray(hasil.route.geometry)) {
    getViewer()?.scene.requestRender();
    return;
  }

  const semuaPilihan = susunDaftarPilihanRute(hasil);
  const indeksAktif = Number.isInteger(hasil.indeksRuteAktif) ? hasil.indeksRuteAktif : 0;

  // 1. Gambar seluruh rute alternatif (opsi lain yang tidak aktif)
  //    Gaya Waze: garis ramping, warna pastel lavender terang (#C4B5FD), outline lembut tanpa dark-blue.
  semuaPilihan.forEach((opt, idx) => {
    if (idx === indeksAktif) return;
    const geom = opt.route?.geometry;
    if (!Array.isArray(geom) || geom.length < 2) return;

    const altPositions = geometryToCartesianArray(geom, 14);

    // Casing tipis lavender-ungu lembut (bukan dark blue) agar batas garis tetap rapi
    routeDataSource.entities.add({
      id: `route-alt-casing-${idx}`,
      properties: { routeOptionIndex: idx },
      polyline: {
        positions: altPositions,
        width: 5.5,
        clampToGround: true,
        classificationType: Cesium.ClassificationType.TERRAIN,
        material: Cesium.Color.fromCssColorString('#A78BFA').withAlpha(0.45),
      },
    });

    // Garis inti pastel lavender terang ala Waze (Other Options)
    routeDataSource.entities.add({
      id: `route-alt-line-${idx}`,
      properties: { routeOptionIndex: idx },
      polyline: {
        positions: altPositions,
        width: 3.6,
        clampToGround: true,
        classificationType: Cesium.ClassificationType.TERRAIN,
        material: Cesium.Color.fromCssColorString('#C4B5FD').withAlpha(0.95),
      },
    });

    // Lencana (pill) melayang pada rute alternatif agar pengguna dapat melihat & mengklik langsung di peta
    const anchorRatio = Math.min(0.75, Math.max(0.28, 0.35 + (idx - 1) * 0.22));
    const midPair = geom[Math.floor(geom.length * anchorRatio)];
    if (Array.isArray(midPair) && midPair.length >= 2) {
      const effMin = opt.score?.breakdown?.time?.effectiveDurationMin
        ?? Math.max(1, Math.round((opt.route.durationS || 0) / 60));
      routeDataSource.entities.add({
        id: `route-alt-badge-${idx}`,
        position: Cesium.Cartesian3.fromDegrees(midPair[0], midPair[1], 28),
        properties: { routeOptionIndex: idx },
        label: {
          text: `Route ${idx + 1} · ${effMin} min`,
          font: '700 11.5px Manrope, -apple-system, sans-serif',
          showBackground: true,
          backgroundColor: Cesium.Color.fromCssColorString('#FFFFFF').withAlpha(0.96),
          backgroundPadding: new Cesium.Cartesian2(10, 5),
          fillColor: Cesium.Color.fromCssColorString('#581C87'),
          style: Cesium.LabelStyle.FILL,
          verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
          pixelOffset: new Cesium.Cartesian2(0, -10),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      });
    }
  });

  // 2. Gambar rute aktif (terpilih) paling atas ala Waze (Deep Royal Purple, ramping & kontras maksimal)
  const mainPositions = geometryToCartesianArray(hasil.route.geometry, 18);
  if (mainPositions.length >= 2) {
    // Casing gelap senada ungu tua pekat (#2E1065) agar garis terlihat tegas dan terpisah dari basemap
    routeDataSource.entities.add({
      id: 'route-main-casing',
      properties: { routeOptionIndex: indeksAktif },
      polyline: {
        positions: mainPositions,
        width: 8.5,
        clampToGround: true,
        classificationType: Cesium.ClassificationType.TERRAIN,
        material: Cesium.Color.fromCssColorString('#2E1065').withAlpha(0.92),
      },
    });

    // Garis inti ungu tua ramping ala Waze (Selected Route)
    routeDataSource.entities.add({
      id: 'route-main-line',
      properties: { routeOptionIndex: indeksAktif },
      polyline: {
        positions: mainPositions,
        width: 5.6,
        clampToGround: true,
        classificationType: Cesium.ClassificationType.TERRAIN,
        material: Cesium.Color.fromCssColorString('#581C87'),
      },
    });
  }

  // 3. Tambahkan pin Titik Awal dan Tujuan (identik dengan simbol search bar)
  const firstPair = hasil.route.geometry[0];
  const lastPair = hasil.route.geometry[hasil.route.geometry.length - 1];
  const asal = hasil.asal || (firstPair ? { lon: firstPair[0], lat: firstPair[1], nama: 'Origin' } : null);
  const tujuan = hasil.tujuan || (lastPair ? { lon: lastPair[0], lat: lastPair[1], nama: 'Destination' } : null);

  if (asal) {
    routeDataSource.entities.add({
      id: 'route-pin-origin',
      position: Cesium.Cartesian3.fromDegrees(asal.lon, asal.lat, 0),
      billboard: {
        image: buatPinTitikAwal(),
        width: 36,
        height: 44,
        verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
        heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
      label: {
        text: `Origin · ${asal.nama}`,
        font: '700 11.5px Manrope, -apple-system, sans-serif',
        showBackground: true,
        backgroundColor: Cesium.Color.fromCssColorString('#FFFFFF').withAlpha(0.96),
        backgroundPadding: new Cesium.Cartesian2(9, 4),
        fillColor: Cesium.Color.fromCssColorString('#0A2E6B'),
        style: Cesium.LabelStyle.FILL,
        verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
        heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
        pixelOffset: new Cesium.Cartesian2(0, -48),
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
    });
  }

  if (tujuan) {
    routeDataSource.entities.add({
      id: 'route-pin-dest',
      position: Cesium.Cartesian3.fromDegrees(tujuan.lon, tujuan.lat, 0),
      billboard: {
        image: buatPinTitikTujuan(),
        width: 36,
        height: 44,
        verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
        heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
      label: {
        text: `Dest · ${tujuan.nama}`,
        font: '700 11.5px Manrope, -apple-system, sans-serif',
        showBackground: true,
        backgroundColor: Cesium.Color.fromCssColorString('#FFFFFF').withAlpha(0.96),
        backgroundPadding: new Cesium.Cartesian2(9, 4),
        fillColor: Cesium.Color.fromCssColorString('#DC2626'),
        style: Cesium.LabelStyle.FILL,
        verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
        heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
        pixelOffset: new Cesium.Cartesian2(0, -48),
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
    });
  }

  if (!hasil.hanyaGantiPilihan) {
    flyToRouteBounds(hasil.route.geometry);
  }
  getViewer()?.scene.requestRender();
}

export function clearRouteOnMap() {
  if (!routeDataSource) return;
  routeDataSource.entities.removeAll();
  getViewer()?.scene.requestRender();
}

let pinStepFocusDataUrl = null;

/**
 * Membuat ikon titik manuver (Turn-by-Turn step focus) solid tanpa efek pendaran neon.
 */
function buatPinFokusLangkah() {
  if (pinStepFocusDataUrl) return pinStepFocusDataUrl;

  const size = 36;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const cx = size / 2;
  const cy = size / 2;

  // 1. Bayangan kontak tanah halus
  ctx.beginPath();
  ctx.ellipse(cx, cy + 11, 7, 2.2, 0, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(15, 23, 42, 0.25)';
  ctx.fill();

  // 2. Lingkaran dasar Deep Navy (#0A2E6B)
  ctx.beginPath();
  ctx.arc(cx, cy, 11, 0, Math.PI * 2);
  ctx.fillStyle = '#0A2E6B';
  ctx.fill();

  // Garis tepi putih tegas
  ctx.lineWidth = 2.2;
  ctx.strokeStyle = '#FFFFFF';
  ctx.stroke();

  // 3. Inti solid lime green (#A3E635)
  ctx.beginPath();
  ctx.arc(cx, cy, 4.5, 0, Math.PI * 2);
  ctx.fillStyle = '#A3E635';
  ctx.fill();

  pinStepFocusDataUrl = canvas.toDataURL('image/png');
  return pinStepFocusDataUrl;
}

/**
 * Mengarahkan kamera ke titik manuver langkah rute (Turn-by-Turn) yang diklik di sidebar,
 * sekaligus menampilkan penanda fokus pada lokasi belokan tersebut.
 * @param {object} step
 */
export function focusStepOnMap(step) {
  if (!routeDataSource || !step || !Array.isArray(step.location) || step.location.length < 2) return;
  const [lon, lat] = step.location;
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return;

  const existing = routeDataSource.entities.getById('route-step-focus');
  if (existing) {
    routeDataSource.entities.remove(existing);
  }

  const labelText = step.index
    ? `Step ${step.index}: ${step.instruction || step.roadName || 'Waypoint'}`
    : step.instruction || 'Waypoint';

  routeDataSource.entities.add({
    id: 'route-step-focus',
    position: Cesium.Cartesian3.fromDegrees(lon, lat, 0),
    billboard: {
      image: buatPinFokusLangkah(),
      width: 30,
      height: 30,
      verticalOrigin: Cesium.VerticalOrigin.CENTER,
      heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    },
    label: {
      text: labelText.length > 48 ? `${labelText.slice(0, 46)}…` : labelText,
      font: '600 11.5px Manrope, -apple-system, sans-serif',
      showBackground: true,
      backgroundColor: Cesium.Color.fromCssColorString('#0A2E6B').withAlpha(0.94),
      backgroundPadding: new Cesium.Cartesian2(9, 4),
      fillColor: Cesium.Color.WHITE,
      style: Cesium.LabelStyle.FILL,
      verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
      heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
      pixelOffset: new Cesium.Cartesian2(0, -20),
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    },
  });

  flyToCoordinates({ lon, lat, height: 1150, duration: 1.0 });
  getViewer()?.scene.requestRender();
}

let pinUserLocationDataUrl = null;

/**
 * Membuat ikon titik lokasi pengguna saat ini (blue GPS beacon dengan ring putih bersih).
 */
function buatPinLokasiPengguna() {
  if (pinUserLocationDataUrl) return pinUserLocationDataUrl;

  const size = 44;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const cx = size / 2;
  const cy = size / 2;

  // 1. Lingkaran akurasi luar semi-transparan
  ctx.beginPath();
  ctx.arc(cx, cy, 18, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(2, 132, 255, 0.16)';
  ctx.fill();

  // 2. Lingkaran putih penegas dengan bayangan kontak halus
  ctx.beginPath();
  ctx.arc(cx, cy, 11, 0, Math.PI * 2);
  ctx.fillStyle = '#FFFFFF';
  ctx.shadowColor = 'rgba(15, 23, 42, 0.25)';
  ctx.shadowBlur = 4;
  ctx.shadowOffsetY = 1.5;
  ctx.fill();
  ctx.shadowColor = 'transparent';

  // 3. Inti biru pekat (GPS beacon core)
  ctx.beginPath();
  ctx.arc(cx, cy, 7.5, 0, Math.PI * 2);
  ctx.fillStyle = '#0284FF';
  ctx.fill();

  // 4. Titik pusat putih
  ctx.beginPath();
  ctx.arc(cx, cy, 2.8, 0, Math.PI * 2);
  ctx.fillStyle = '#FFFFFF';
  ctx.fill();

  pinUserLocationDataUrl = canvas.toDataURL('image/png');
  return pinUserLocationDataUrl;
}

/**
 * Menampilkan penanda lokasi pengguna saat ini pada peta Cesium.
 * @param {number} lon
 * @param {number} lat
 */
export function showUserLocationOnMap(lon, lat) {
  if (!routeDataSource) return;

  const existing = routeDataSource.entities.getById('user-current-location');
  if (existing) {
    routeDataSource.entities.remove(existing);
  }

  routeDataSource.entities.add({
    id: 'user-current-location',
    position: Cesium.Cartesian3.fromDegrees(lon, lat, 24),
    billboard: {
      image: buatPinLokasiPengguna(),
      width: 36,
      height: 36,
      verticalOrigin: Cesium.VerticalOrigin.CENTER,
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    },
    label: {
      text: 'Your Location',
      font: '600 11.5px Manrope, -apple-system, sans-serif',
      showBackground: true,
      backgroundColor: Cesium.Color.fromCssColorString('#FFFFFF').withAlpha(0.96),
      backgroundPadding: new Cesium.Cartesian2(8, 4),
      fillColor: Cesium.Color.fromCssColorString('#0284FF'),
      style: Cesium.LabelStyle.FILL,
      verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
      pixelOffset: new Cesium.Cartesian2(0, -22),
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    },
  });

  getViewer()?.scene.requestRender();
}

export async function initRouteLayer() {
  const viewer = getViewer();
  if (!viewer) return;
  if (!routeDataSource) {
    routeDataSource = new Cesium.CustomDataSource('jaksafe-route');
    await viewer.dataSources.add(routeDataSource);
  }

  if (!routeClickHandler) {
    routeClickHandler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
    routeClickHandler.setInputAction((movement) => {
      const picked = viewer.scene.pick(movement.position);
      if (!Cesium.defined(picked) || !picked.id) return;
      const entity = picked.id;
      const routeIdx = entity?.properties?.routeOptionIndex?.getValue?.();
      if (Number.isInteger(routeIdx)) {
        pilihRuteByIndex(routeIdx);
      }
    }, Cesium.ScreenSpaceEventType.LEFT_CLICK);
  }
}
