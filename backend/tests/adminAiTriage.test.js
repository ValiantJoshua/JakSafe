import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createApp } from '../src/app.js';
import { getCameraById, loadCatalog } from '../src/services/cctvCatalog.js';
import { recordCameraHealth } from '../src/services/cctvHealthService.js';
import { register } from '../src/services/authService.js';
import { updateUserRole } from '../src/db/storageService.js';
import { resetCatalogOverridesCache, getCatalogOverridesMapSync } from '../src/db/cctvCatalogStore.js';

test('Admin AI-in-the-Loop Triage: RBAC, read-only proposal invariant, and human-approved execution', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jaksafe-triage-'));
  const prevStorage = process.env.JAKSAFE_LOCAL_STORAGE_PATH;
  const prevOverrides = process.env.JAKSAFE_CCTV_OVERRIDES_PATH;
  const prevLogs = process.env.JAKSAFE_EXECUTION_LOG_PATH;
  const prevKey = process.env.GEMINI_API_KEY;

  process.env.JAKSAFE_LOCAL_STORAGE_PATH = path.join(tmpDir, 'users.json');
  process.env.JAKSAFE_CCTV_OVERRIDES_PATH = path.join(tmpDir, 'overrides.json');
  process.env.JAKSAFE_EXECUTION_LOG_PATH = path.join(tmpDir, 'logs.json');
  process.env.GEMINI_API_KEY = ''; // Deterministic Zero-Key test mode
  resetCatalogOverridesCache();

  const app = createApp();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    if (prevStorage === undefined) delete process.env.JAKSAFE_LOCAL_STORAGE_PATH;
    else process.env.JAKSAFE_LOCAL_STORAGE_PATH = prevStorage;
    if (prevOverrides === undefined) delete process.env.JAKSAFE_CCTV_OVERRIDES_PATH;
    else process.env.JAKSAFE_CCTV_OVERRIDES_PATH = prevOverrides;
    if (prevLogs === undefined) delete process.env.JAKSAFE_EXECUTION_LOG_PATH;
    else process.env.JAKSAFE_EXECUTION_LOG_PATH = prevLogs;
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
    resetCatalogOverridesCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Unauthenticated requests MUST return 401
  const unauth1 = await fetch(`${baseUrl}/api/admin/ai/triage`, { method: 'POST' });
  assert.equal(unauth1.status, 401);
  const unauth2 = await fetch(`${baseUrl}/api/admin/ai/triage/execute`, { method: 'POST' });
  assert.equal(unauth2.status, 401);

  // 2. Standard user MUST receive 403 Forbidden
  const regUser = await (await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Regular User', email: 'regular@example.com', password: 'Password123!' }),
  })).json();

  const forbid1 = await fetch(`${baseUrl}/api/admin/ai/triage`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${regUser.token}` },
  });
  assert.equal(forbid1.status, 403);

  const forbid2 = await fetch(`${baseUrl}/api/admin/ai/triage/execute`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${regUser.token}` },
    body: JSON.stringify({ actions: [{ cameraId: 'any', action: 'disable' }] }),
  });
  assert.equal(forbid2.status, 403);

  // 3. Register & promote Admin via storageService
  const regAdmin = await register({ email: 'opsadmin@example.com', password: 'AdminPassword123!', name: 'Ops Admin' });
  await updateUserRole(regAdmin.user.id, 'admin');
  const adminLogin = await (await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'opsadmin@example.com', password: 'AdminPassword123!' }),
  })).json();
  assert.ok(adminLogin.token);

  // Mark 2 real catalog cameras offline (one chronic 404 -> disable, one timeout -> probe)
  const sampleCams = loadCatalog({ includeDisabled: false }).slice(0, 2);
  const [camHard, camTransient] = sampleCams;
  recordCameraHealth(camHard.id, { status: 'offline', reason: 'HTTP 404 Not Found', latencyMs: 120 });
  recordCameraHealth(camTransient.id, { status: 'offline', reason: 'camera timeout', latencyMs: 10000 });

  // 4. Generate Read-Only AI Triage Proposal
  const propRes = await fetch(`${baseUrl}/api/admin/ai/triage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminLogin.token}` },
    body: JSON.stringify({ maxProposals: 10 }),
  });
  assert.equal(propRes.status, 200);
  const propJson = await propRes.json();
  assert.equal(propJson.ok, true);
  assert.equal(propJson.readOnlyProposal, true);
  assert.ok(propJson.proposals.length >= 2);

  const pHard = propJson.proposals.find((p) => p.cameraId === camHard.id);
  const pTrans = propJson.proposals.find((p) => p.cameraId === camTransient.id);
  assert.equal(pHard?.recommendedAction, 'disable');
  assert.equal(pTrans?.recommendedAction, 'probe');

  // READ-ONLY INVARIANT: Neither camera was disabled yet!
  assert.equal(getCameraById(camHard.id, { includeDisabled: true }).enabled, true);
  assert.equal(getCameraById(camTransient.id, { includeDisabled: true }).enabled, true);

  // 5. Validation: empty actions -> 400
  const badExec = await fetch(`${baseUrl}/api/admin/ai/triage/execute`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminLogin.token}` },
    body: JSON.stringify({ actions: [] }),
  });
  assert.equal(badExec.status, 400);

  // 6. Human Admin approves ONLY camHard disable (leaves camTransient untouched)
  const execRes = await fetch(`${baseUrl}/api/admin/ai/triage/execute`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminLogin.token}` },
    body: JSON.stringify({
      actions: [{ cameraId: camHard.id, action: 'disable' }],
      decisionNote: 'Verified persistent 404 during triage review',
    }),
  });
  assert.equal(execRes.status, 200);
  const execJson = await execRes.json();
  assert.equal(execJson.ok, true);
  assert.equal(execJson.disabledCount, 1);
  assert.equal(execJson.probedCount, 0);

  // Verify ONLY approved camera was disabled and updatedBy audit attribution is recorded
  assert.equal(getCameraById(camHard.id, { includeDisabled: true }).enabled, false);
  assert.equal(getCameraById(camTransient.id, { includeDisabled: true }).enabled, true);
  const overrideEntry = getCatalogOverridesMapSync().get(camHard.id);
  assert.equal(overrideEntry?.updatedBy, 'opsadmin@example.com');
});
