/*
   Bridge antara Map Actions yang dikirim chatbot Ask JakSafe dengan kanvas CesiumJS
   serta panel hasil rute JakSafe.
*/

import * as Cesium from 'cesium';
import { flyToCoordinates, getViewer } from './cesiumViewer.js';
import { renderRouteOnMap } from './routeLayer.js';
import { setCctvLayerEnabled, bukaPopupKameraPeta } from './cctvLayer.js';
import { setState } from '../state/appState.js';
import { registerCustomPlace } from '../config/jakartaPlaces.js';
import { gambarHasil } from '../ui/controllers/resultController.js';
import { SUMBER_HASIL } from '../config/constants.js';
import { toast } from '../ui/toast.js';

let activeChatPinEntity = null;

function placeHighlightPin(lon, lat, label) {
  const viewer = getViewer();
  if (!viewer) return;

  if (activeChatPinEntity) {
    try {
      viewer.entities.remove(activeChatPinEntity);
    } catch {
      // ignore
    }
    activeChatPinEntity = null;
  }

  activeChatPinEntity = viewer.entities.add({
    position: Cesium.Cartesian3.fromDegrees(lon, lat, 16),
    point: {
      pixelSize: 13,
      color: Cesium.Color.fromCssColorString('#0284FF'),
      outlineColor: Cesium.Color.WHITE,
      outlineWidth: 3,
      heightReference: Cesium.HeightReference.RELATIVE_TO_GROUND,
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    },
    label: {
      text: String(label || 'Pinned Location').replace(/^Focus:\s*/i, ''),
      font: '600 12px Manrope, sans-serif',
      fillColor: Cesium.Color.WHITE,
      showBackground: true,
      backgroundColor: Cesium.Color.fromCssColorString('#0A2E6B').withAlpha(0.92),
      backgroundPadding: new Cesium.Cartesian2(8, 5),
      pixelOffset: new Cesium.Cartesian2(0, -24),
      verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    },
  });
}

function normalizeAgentResult(navRes, action) {
  if (!navRes || !navRes.route) return null;
  const origLat = Number(action.origin?.lat ?? navRes.origin?.lat);
  const origLon = Number(action.origin?.lon ?? navRes.origin?.lon);
  const destLat = Number(action.destination?.lat ?? navRes.destination?.lat);
  const destLon = Number(action.destination?.lon ?? navRes.destination?.lon);

  const asal = {
    id: `chat-orig-${origLat.toFixed(4)}-${origLon.toFixed(4)}`,
    nama: action.originLabel || action.origin?.label || navRes.origin?.label || 'Origin',
    area: 'Greater Jakarta',
    lat: origLat,
    lon: origLon,
  };
  const tujuan = {
    id: `chat-dest-${destLat.toFixed(4)}-${destLon.toFixed(4)}`,
    nama: action.destinationLabel || action.destination?.label || navRes.destination?.label || 'Destination',
    area: 'Greater Jakarta',
    lat: destLat,
    lon: destLon,
  };
  const profil = action.profile || navRes.profile || 'car';

  if (Number.isFinite(origLat) && Number.isFinite(origLon)) registerCustomPlace(asal);
  if (Number.isFinite(destLat) && Number.isFinite(destLon)) registerCustomPlace(tujuan);

  return {
    sumber: SUMBER_HASIL.AGEN,
    asal,
    tujuan,
    profil,
    profile: profil,
    route: navRes.route,
    score: navRes.score,
    air: navRes.air || null,
    traffic: navRes.traffic || null,
    visual: navRes.visual || null,
    reason: navRes.reason || null,
    reasoning: navRes.reasoning || [],
    alternatives: Array.isArray(navRes.alternatives) ? navRes.alternatives : [],
    origin: asal,
    destination: tujuan,
    jejak: [],
    lamaMs: navRes.durationMs || 0,
  };
}

/**
 * Execute a structured Map Action received from Ask JakSafe SSE stream or action chip click.
 */
export async function executeMapAction(action) {
  if (!action || typeof action !== 'object') return false;

  if (action.type === 'fly_to_location') {
    const lat = Number(action.lat);
    const lon = Number(action.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
    placeHighlightPin(lon, lat, action.label);
    flyToCoordinates({
      lon,
      lat,
      height: Number(action.height) || 1800,
      duration: 1.3,
    });
    return true;
  }

  if (action.type === 'plan_route') {
    const hasil = normalizeAgentResult(action.navigationResult, action);
    if (!hasil) {
      toast('Route details unavailable for replay; ask Ask JakSafe again to recalculate.');
      return false;
    }
    setState({
      idAsal: hasil.asal?.id || null,
      idTujuan: hasil.tujuan?.id || null,
      profil: hasil.profil || 'car',
      hasil,
      tampilan: 'hasil',
    });
    try {
      gambarHasil(hasil);
    } catch (err) {
      console.warn('[chatMapAction] gambarHasil warning:', err);
    }
    renderRouteOnMap(hasil);
    return true;
  }

  if (action.type === 'open_nearest_cctv') {
    const cam = action.camera;
    if (!cam || !Number.isFinite(Number(cam.lat)) || !Number.isFinite(Number(cam.lon))) {
      return false;
    }
    setCctvLayerEnabled(true);
    flyToCoordinates({
      lon: Number(cam.lon),
      lat: Number(cam.lat),
      height: 1100,
      duration: 1.2,
    });
    bukaPopupKameraPeta(cam);
    return true;
  }

  return false;
}
