// Split from dashboard/server.mjs (2026-12-27) — see server.mjs header.
import http from 'node:http';
import path from 'node:path';


// ---------------------------------------------------------------------------
// Minimal strict YAML subset — exactly the polymath.yaml §3 schema.
// Supports: maps (2-space indent), lists of scalars / lists of maps,
// inline [a, b] lists, quoted/plain scalars, # comments, --- marker.
// Unknown keys are an ERROR (fail closed — PLAN §3).
// ---------------------------------------------------------------------------
export function stripYamlComment(line) {
  let inS = false, inD = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'" && !inD) inS = !inS;
    else if (c === '"' && !inS) { if (line[i - 1] !== '\\') inD = !inD; }
    else if (c === '#' && !inS && !inD && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) return line.slice(0, i).trimEnd();
  }
  return line;
}
export function parseYamlScalar(raw) {
  const s = raw.trim();
  if (s === '' || s === '~' || s === 'null' || s === 'Null') return null;
  if (s === 'true' || s === 'True') return true;
  if (s === 'false' || s === 'False') return false;
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    try { return JSON.parse(s); } catch { return s.slice(1, -1); }
  }
  if (/^-?\d+$/.test(s)) return Number(s);
  if (/^-?\d+\.\d+$/.test(s)) return Number(s);
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(',').map((x) => parseYamlScalar(x.trim()));
  }
  return s;
}
export function yamlIndent(line) { const m = line.match(/^ */); return m ? m[0].length : 0; }
export function parseYaml(text) {
  const lines = text.split('\n').map((l) => stripYamlComment(l)).filter((l) => l.trim() !== '' && l.trim() !== '---');
  let pos = 0;
  function parseBlock(indent) {
    if (pos >= lines.length) return null;
    const first = lines[pos];
    if (yamlIndent(first) < indent) return null;
    if (first.trim().startsWith('- ') || first.trim() === '-') return parseList(indent);
    return parseMap(indent);
  }
  function parseMap(indent) {
    const obj = {};
    while (pos < lines.length) {
      const line = lines[pos];
      const ind = yamlIndent(line);
      if (ind < indent) break;
      if (ind > indent) throw new Error(`bad indent at line: ${line.trim()}`);
      const trimmed = line.trim();
      if (trimmed.startsWith('- ')) break;
      const colon = trimmed.indexOf(':');
      if (colon === -1) throw new Error(`expected key: value, got: ${trimmed}`);
      const key = trimmed.slice(0, colon).trim();
      const rest = trimmed.slice(colon + 1).trim();
      pos++;
      if (rest !== '') { obj[key] = parseYamlScalar(rest); continue; }
      // nested block or empty value
      if (pos < lines.length && yamlIndent(lines[pos]) > indent) obj[key] = parseBlock(yamlIndent(lines[pos]));
      else obj[key] = null;
    }
    return obj;
  }
  function parseList(indent) {
    const arr = [];
    while (pos < lines.length) {
      const line = lines[pos];
      const ind = yamlIndent(line);
      if (ind < indent) break;
      const trimmed = line.trim();
      if (!trimmed.startsWith('- ')) break;
      const after = trimmed.slice(2);
      const itemIndent = ind + 2;
      if (after === '') {
        pos++;
        arr.push(pos < lines.length && yamlIndent(lines[pos]) >= itemIndent ? parseBlock(yamlIndent(lines[pos])) : null);
        continue;
      }
      const colon = after.indexOf(':');
      if (colon !== -1 && !after.startsWith('"') && !after.startsWith("'") && !after.startsWith('[')) {
        // inline map start: "- key: value" then continuation lines at itemIndent
        const obj = {};
        const key = after.slice(0, colon).trim();
        const rest = after.slice(colon + 1).trim();
        obj[key] = rest !== '' ? parseYamlScalar(rest) : null;
        pos++;
        while (pos < lines.length) {
          const l2 = lines[pos];
          const i2 = yamlIndent(l2);
          if (i2 < itemIndent || l2.trim().startsWith('- ')) break;
          const t2 = l2.trim();
          const c2 = t2.indexOf(':');
          if (c2 === -1) throw new Error(`expected key: value, got: ${t2}`);
          const k2 = t2.slice(0, c2).trim();
          const r2 = t2.slice(c2 + 1).trim();
          pos++;
          if (r2 !== '') { obj[k2] = parseYamlScalar(r2); continue; }
          obj[k2] = (pos < lines.length && yamlIndent(lines[pos]) > i2) ? parseBlock(yamlIndent(lines[pos])) : null;
        }
        arr.push(obj);
        continue;
      }
      arr.push(parseYamlScalar(after));
      pos++;
    }
    return arr;
  }
  const out = parseBlock(0);
  if (pos < lines.length) throw new Error(`trailing content: ${lines[pos].trim()}`);
  return out === null ? {} : out;
}
export function yamlScalarOut(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return String(v);
  const s = String(v);
  if (s === '' || /[:#\[\]{}&*!|>'"%@`,]/.test(s) || /^\s|\s$/.test(s) || s === 'true' || s === 'false' || s === 'null' || /^-?\d+(\.\d+)?$/.test(s)) return JSON.stringify(s);
  return s;
}
export function dumpYaml(obj, indent = 0) {
  const pad = ' '.repeat(indent);
  const lines = [];
  if (Array.isArray(obj)) {
    for (const item of obj) {
      if (item !== null && typeof item === 'object') {
        const sub = dumpYaml(item, indent + 2).split('\n');
        lines.push(pad + '- ' + sub[0].trimStart());
        lines.push(...sub.slice(1));
      } else {
        lines.push(pad + '- ' + yamlScalarOut(item));
      }
    }
    return lines.join('\n');
  }
  for (const [k, v] of Object.entries(obj)) {
    if (v !== null && typeof v === 'object') {
      if (Array.isArray(v) && v.length === 0) { lines.push(pad + k + ': []'); continue; }
      lines.push(pad + k + ':');
      lines.push(dumpYaml(v, indent + 2));
    } else {
      lines.push(pad + k + ': ' + yamlScalarOut(v));
    }
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// polymath.yaml validation (scaffold-design §3 schema, decision #14/#18).
// Returns an array of error strings; empty = valid.
// ---------------------------------------------------------------------------
export const TOP_KEYS = new Set(['version', 'project', 'runtime', 'install', 'build', 'run', 'ports', 'services', 'sandbox', 'health', 'env_file']);
export const LANGUAGES = new Set(['node', 'rust', 'python', 'go', 'jdk']);
export const NETWORKS = new Set(['none', 'internal-only', 'full', 'host']);
export function isInt(v) { return typeof v === 'number' && Number.isInteger(v); }
export function validatePolymathYaml(cfg) {
  const errs = [];
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return ['top level must be a mapping'];
  for (const k of Object.keys(cfg)) if (!TOP_KEYS.has(k)) errs.push(`unknown top-level key: ${k}`);
  if (cfg.version !== 1) errs.push('version must be 1');
  if (cfg.project !== undefined && (typeof cfg.project !== 'string' || !cfg.project.trim())) errs.push('project must be a non-empty string');
  if (!cfg.runtime || typeof cfg.runtime !== 'object') errs.push('runtime block is required');
  else {
    if (!LANGUAGES.has(cfg.runtime.language)) errs.push(`runtime.language must be one of ${[...LANGUAGES].join(', ')}`);
    if (cfg.runtime.version !== undefined && typeof cfg.runtime.version !== 'string') errs.push('runtime.version must be a string');
    if (cfg.runtime.image !== undefined && typeof cfg.runtime.image !== 'string') errs.push('runtime.image must be a string');
  }
  for (const blk of ['install', 'build', 'run']) {
    if (cfg[blk] !== undefined) {
      if (typeof cfg[blk] !== 'object' || cfg[blk] === null) errs.push(`${blk} must be a mapping`);
      else if (cfg[blk].command !== undefined && typeof cfg[blk].command !== 'string') errs.push(`${blk}.command must be a string`);
    }
  }
  if (cfg.ports !== undefined) {
    if (!Array.isArray(cfg.ports)) errs.push('ports must be a list');
    else cfg.ports.forEach((p, i) => {
      if (!p || typeof p !== 'object') { errs.push(`ports[${i}] must be a mapping`); return; }
      if (!isInt(p.container) || p.container < 1 || p.container > 65535) errs.push(`ports[${i}].container must be 1-65535`);
      if (!isInt(p.host) || p.host < 1 || p.host > 65535) errs.push(`ports[${i}].host must be 1-65535`);
      if (p.protocol !== undefined && p.protocol !== 'tcp' && p.protocol !== 'udp') errs.push(`ports[${i}].protocol must be tcp or udp`);
      if (p.publish !== undefined && typeof p.publish !== 'boolean') errs.push(`ports[${i}].publish must be true/false`);
    });
  }
  if (cfg.services !== undefined) {
    if (!Array.isArray(cfg.services)) errs.push('services must be a list');
    else cfg.services.forEach((s, i) => {
      if (!s || typeof s !== 'object') { errs.push(`services[${i}] must be a mapping`); return; }
      if (typeof s.name !== 'string' || !s.name.trim()) errs.push(`services[${i}].name is required`);
      if (typeof s.image !== 'string' || !s.image.trim()) errs.push(`services[${i}].image is required`);
      if (s.volumes !== undefined && !Array.isArray(s.volumes)) errs.push(`services[${i}].volumes must be a list`);
    });
  }
  if (cfg.sandbox !== undefined) {
    const sb = cfg.sandbox;
    if (typeof sb !== 'object' || sb === null) errs.push('sandbox must be a mapping');
    else {
      if (sb.memory_mb !== undefined && (!isInt(sb.memory_mb) || sb.memory_mb <= 0)) errs.push('sandbox.memory_mb must be an integer > 0');
      if (sb.cpu !== undefined && (typeof sb.cpu !== 'number' || sb.cpu <= 0)) errs.push('sandbox.cpu must be a number > 0');
      if (sb.pids !== undefined && (!isInt(sb.pids) || sb.pids <= 0)) errs.push('sandbox.pids must be an integer > 0');
      if (sb.disk_mb !== undefined && sb.disk_mb !== null && (!isInt(sb.disk_mb) || sb.disk_mb <= 0)) errs.push('sandbox.disk_mb must be an integer > 0 or null');
      if (sb.network !== undefined && !NETWORKS.has(sb.network)) errs.push(`sandbox.network must be one of ${[...NETWORKS].join(', ')}`);
      if (sb.readonly_rootfs !== undefined && typeof sb.readonly_rootfs !== 'boolean') errs.push('sandbox.readonly_rootfs must be true/false');
      if (sb.cap_drop !== undefined && (!Array.isArray(sb.cap_drop) || sb.cap_drop.some((c) => typeof c !== 'string'))) errs.push('sandbox.cap_drop must be a list of strings');
    }
  }
  if (cfg.health !== undefined) {
    const h = cfg.health;
    if (typeof h !== 'object' || h === null) errs.push('health must be a mapping');
    else {
      if (h.http !== undefined && h.http !== null) {
        if (typeof h.http !== 'object') errs.push('health.http must be a mapping or null');
        else {
          if (h.http.path !== undefined && (typeof h.http.path !== 'string' || !h.http.path.startsWith('/'))) errs.push('health.http.path must start with /');
          if (h.http.port !== undefined && (!isInt(h.http.port) || h.http.port < 1 || h.http.port > 65535)) errs.push('health.http.port must be 1-65535');
        }
      }
      if (h.interval_s !== undefined && (!isInt(h.interval_s) || h.interval_s <= 0)) errs.push('health.interval_s must be an integer > 0');
      if (h.timeout_s !== undefined && (!isInt(h.timeout_s) || h.timeout_s <= 0)) errs.push('health.timeout_s must be an integer > 0');
    }
  }
  if (cfg.env_file !== undefined && typeof cfg.env_file !== 'string') errs.push('env_file must be a string');
  return errs;
}
