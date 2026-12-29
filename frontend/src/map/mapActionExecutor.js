/*
   Bridge antara Map Actions yang dikirim chatbot Ask JakSafe dengan kanvas CesiumJS
   serta panel hasil rute JakSafe.
*/

import * as Cesium from 'cesium';
import { flyToCoordinates, getViewer } from './cesiumViewer.js';
import { renderRouteOnMap } from './routeLayer.js';
import { setCctvLayerEnabled, bukaPopupKameraPeta } from './cctvLayer.js';
import { setState } from '../state/appState.js';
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
  return {
    sumber: SUMBER_HASIL.AGEN,
    route: navRes.route,
    score: navRes.score,
    air: navRes.air || null,
    traffic: navRes.traffic || null,
    visual: navRes.visual || null,
    reason: navRes.reason || null,
    reasoning: navRes.reasoning || [],
    alternatives: Array.isArray(navRes.alternatives) ? navRes.alternatives : [],
    origin: action.origin || navRes.origin || null,
    destination: action.destination || navRes.destination || null,
    profile: action.profile || navRes.profile || 'car',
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
      profil: hasil.profile || 'car',
      hasil,
      tampilan: 'result',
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
