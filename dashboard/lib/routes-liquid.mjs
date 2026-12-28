// Split from dashboard/server.mjs (2026-12-27) — see server.mjs header.
// LiquidRuntime control plane routes (/api/liquid/*, Scope B, decisions #55–#57).
// The handler lives in ./liquid.mjs; this module is only the wiring the
// ADR-004 split dropped — the live server.mjs never imported liquid.mjs,
// so /api/liquid/* fell through to 404. Restored 2026-12-29.
import { STATE_DIR } from './config.mjs';
import { createLiquidControl } from './liquid.mjs';
import { readJsonBodySafe } from './projects.mjs';
import { errJson, json, logAction, nowIso, readJsonFile, writeJsonFile } from './util.mjs';

// Same construction as the pre-split server.mjs (commit 7d10d48, line 4091):
// stateDir + the stdlib helpers the control plane needs.
const liquidControl = createLiquidControl({
  stateDir: STATE_DIR, readJsonFile, writeJsonFile, logAction, readJsonBodySafe, json, errJson, nowIso,
});

export async function routeLiquid(req, res, method, p, u) {
  if (!p.startsWith('/api/liquid')) return;
  await liquidControl.liquidRoute(req, res, method, p);
}
