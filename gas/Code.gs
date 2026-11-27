/**
 * TCT Damage Viewer — ฐานข้อมูลบน Google Sheet + Google Drive
 * ---------------------------------------------------------------
 * - รายการความเสียหาย: Google Sheet แท็บ "tags" (1 แถว = 1 รายการ)
 * - กริด/จุด save: ไฟล์ JSON ในโฟลเดอร์ meta
 * - รูปถ่าย: photos/<doc>/ (รูปก่อนซ่อม) และ photos/<doc>/after/ (รูปหลังซ่อม)
 * - สิทธิ์แก้ไข 3 ระดับ: owner (เจ้าของ) / team (ทีม Performax) / cpac (ทีมลูกค้า)
 *   รหัสเก็บเป็นค่าแฮชใน Script Properties (KEYS) — รหัสเจ้าของเดิม (EDIT_KEY) ยังใช้ได้
 * - ก่อนที่ CPAC จะเขียนครั้งแรกหลังจากคนอื่นแก้ไข ระบบสำรองชีตไว้ใน backup/auto อัตโนมัติ
 *
 * ติดตั้ง: ใส่ EDIT_KEY ใน Project Settings > Script Properties แล้วรัน setup() หนึ่งครั้ง
 * จากนั้น Deploy เป็น Web app (Execute as: Me, Who has access: Anyone)
 */

const ROOT_NAME = 'TCT Damage Viewer — ฐานข้อมูล';
const SHEET_NAME = 'tags';
const COLS = ['doc', 'id', 'surface', 'kind', 'type', 'severity', 'element', 'zone', 'gridText', 'locText',
  'description', 'note', 'area', 'reportArea', 'width', 'length', 'perimeter', 'repairStatus', 'date',
  'inspector', 'source', 'reportPage', 'approx', 'rangeBox', 'photoCount', 'tilt', 'createdAt', 'updatedAt',
  'updatedBy', 'serverUpdatedAt', 'position', 'points', 'camera', 'extra',
  'severityBefore', 'repairDate', 'repairMethod', 'photoBytes', 'photoAfterCount', 'photoAfterBytes', 'updatedRole', 'createdRole'];
const NUM = { severity: 1, area: 1, reportArea: 1, width: 1, length: 1, perimeter: 1, reportPage: 1, photoCount: 1, tilt: 1,
  severityBefore: 1, photoBytes: 1, photoAfterCount: 1, photoAfterBytes: 1 };
const BOOL = { approx: 1, rangeBox: 1 };
const JSONC = { position: 1, points: 1, camera: 1, extra: 1 };
const PHOTO_FIELDS = ['photoCount', 'photoBytes', 'photoAfterCount', 'photoAfterBytes'];
const CHUNK = 90000;
const ROLE_NAME = { owner: 'Siriphong', team: 'DekST', cpac: 'CPAC' };
// งานที่ CPAC ทำไม่ได้ (ลบ/นำเข้า/ย้อนกลับ/แก้กริด/จุด save)
const STAFF_ONLY = { setMeta: 1, setPhotos: 1, setPhotosMany: 1, import: 1, listBackups: 1, restoreBackup: 1, backfillPhotoInfo: 1, setRoleKey: 1 };

function props_() { return PropertiesService.getScriptProperties(); }
function prop_(k) { return props_().getProperty(k); }

// ---------- ติดตั้งครั้งแรก ----------
function setup() {
  const p = props_();
  if (!p.getProperty('EDIT_KEY')) throw new Error('ใส่ EDIT_KEY ใน Script Properties ก่อน');
  let root;
  if (p.getProperty('ROOT_ID')) root = DriveApp.getFolderById(p.getProperty('ROOT_ID'));
  else { root = DriveApp.createFolder(ROOT_NAME); p.setProperty('ROOT_ID', root.getId()); }
  if (!p.getProperty('META_ID')) p.setProperty('META_ID', root.createFolder('meta').getId());
  if (!p.getProperty('PHOTO_ID')) p.setProperty('PHOTO_ID', root.createFolder('photos').getId());
  if (!p.getProperty('BACKUP_ID')) p.setProperty('BACKUP_ID', root.createFolder('backup').getId());
  if (!p.getProperty('SHEET_ID')) {
    const ss = SpreadsheetApp.create('TCT — รายการความเสียหาย (ฐานข้อมูล)');
    DriveApp.getFileById(ss.getId()).moveTo(root);
    const sh = ss.getSheets()[0]; sh.setName(SHEET_NAME);
    sh.getRange(1, 1, 1, COLS.length).setValues([COLS]).setFontWeight('bold').setBackground('#f3f3f3');
    sh.getRange(1, 1, sh.getMaxRows(), COLS.length).setNumberFormat('@');
    sh.setFrozenRows(1); sh.setFrozenColumns(2);
    p.setProperty('SHEET_ID', ss.getId());
  }
  if (!p.getProperty('REV')) p.setProperty('REV', '1');
  return 'ok: ' + root.getUrl();
}

// ---------- สิทธิ์ ----------
function hash_(s) {
  let salt = prop_('SALT');
  if (!salt) { salt = Utilities.getUuid(); props_().setProperty('SALT', salt); }
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + '|' + s, Utilities.Charset.UTF_8)
    .map(function (b) { return ('0' + (b & 255).toString(16)).slice(-2); }).join('');
}
function auth_(key) {
  if (!key) return null;
  if (key === prop_('EDIT_KEY')) return { role: 'owner', name: ROLE_NAME.owner };
  const keys = JSON.parse(prop_('KEYS') || '{}');
  const r = keys[hash_(String(key))];
  return r ? { role: r.role, name: r.name || ROLE_NAME[r.role] || r.role } : null;
}
function setRoleKey_(body) {
  if (!/^(team|cpac|owner)$/.test(String(body.role))) throw new Error('bad-role');
  if (!body.newKey || String(body.newKey).length < 6) throw new Error('key-too-short');
  const keys = JSON.parse(prop_('KEYS') || '{}');
  Object.keys(keys).forEach(function (h) { if (keys[h].role === body.role && body.replace) delete keys[h]; });
  keys[hash_(String(body.newKey))] = { role: body.role, name: body.name || ROLE_NAME[body.role] };
  props_().setProperty('KEYS', JSON.stringify(keys));
  return { roles: Object.keys(keys).map(function (h) { return keys[h].role + ':' + keys[h].name; }) };
}

// ---------- HTTP ----------
function doGet(e) {
  const q = (e && e.parameter) || {};
  try {
    if (q.a === 'rev') return out_({ ok: true, rev: rev_(), metaRevs: metaRevs_() });
    if (q.a === 'all') return outText_(allJson_());
    if (q.a === 'metas') return out_({ ok: true, metas: readMetas_(String(q.names || '').split(',').filter(String)), metaRevs: metaRevs_() });
    if (q.a === 'photos') return out_({ ok: true, photos: readPhotos_(q.doc, q.group) });
    return out_({ ok: true, service: 'tct-damage-db', rev: rev_() });
  } catch (err) { return out_({ ok: false, error: String(err && err.message || err) }); }
}

function doPost(e) {
  let body;
  try { body = JSON.parse(e.postData.contents); } catch (err) { return out_({ ok: false, error: 'bad-json' }); }
  const who = body && auth_(body.key);
  if (!who) return out_({ ok: false, error: 'denied' });
  if (body.a === 'check') return out_({ ok: true, role: who.role, name: who.name });
  if (who.role === 'cpac' && STAFF_ONLY[body.a]) return out_({ ok: false, error: 'not-allowed' });
  if (body.a === 'setRoleKey' && who.role !== 'owner') return out_({ ok: false, error: 'not-allowed' });
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return out_({ ok: false, error: 'busy' });
  try {
    let res = {};
    const writes = { saveTags: 1, deleteTags: 1, setMeta: 1, setPhotos: 1, setPhotosMany: 1, import: 1, addPhotos: 1, deletePhotos: 1, restoreBackup: 1, backfillPhotoInfo: 1 };
    if (writes[body.a]) res.autoBackup = guardCpac_(who);
    if (body.a === 'saveTags') Object.assign(res, saveTags_(body.tags || [], who));
    else if (body.a === 'deleteTags') Object.assign(res, deleteTags_(body.docs || [], who));
    else if (body.a === 'setMeta') Object.assign(res, setMeta_(body.name, body.data, who.name));
    else if (body.a === 'setPhotos') { setPhotos_(body.doc, body.photos || []); updatePhotoInfo_([body.doc]); }
    else if (body.a === 'setPhotosMany') { (body.items || []).forEach(function (it) { setPhotos_(it.doc, it.photos || [], !!body.fresh); }); res.done = (body.items || []).length; }
    else if (body.a === 'addPhotos') Object.assign(res, addPhotos_(body.doc, body.group, body.photos || []));
    else if (body.a === 'deletePhotos') Object.assign(res, deletePhotos_(body.doc, body.group, body.names || []));
    else if (body.a === 'import') Object.assign(res, importAll_(body, who));
    else if (body.a === 'listBackups') Object.assign(res, listBackups_());
    else if (body.a === 'restoreBackup') Object.assign(res, restoreBackup_(body.id, who));
    else if (body.a === 'backfillPhotoInfo') Object.assign(res, backfillPhotoInfo_(body.offset || 0, body.limit || 120));
    else if (body.a === 'setRoleKey') Object.assign(res, setRoleKey_(body));
    else return out_({ ok: false, error: 'unknown-action' });
    if (writes[body.a]) props_().setProperty('LAST_ROLE', who.role);
    return out_(Object.assign({ ok: true, rev: rev_(), role: who.role }, res));
  } catch (err) {
    return out_({ ok: false, error: String(err && err.message || err) });
  } finally { lock.releaseLock(); }
}

function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function outText_(s) { return ContentService.createTextOutput(s).setMimeType(ContentService.MimeType.JSON); }

// ---------- สำรองอัตโนมัติก่อน CPAC แก้ไข ----------
function autoFolder_() {
  let id = prop_('AUTO_BACKUP_ID');
  if (id) { try { return DriveApp.getFolderById(id); } catch (e) {} }
  const f = DriveApp.getFolderById(prop_('BACKUP_ID')).createFolder('auto');
  props_().setProperty('AUTO_BACKUP_ID', f.getId());
  return f;
}
function snapshot_(label) {
  const ts = Utilities.formatDate(new Date(), 'Asia/Bangkok', 'yyyy-MM-dd HH:mm');
  const f = DriveApp.getFileById(prop_('SHEET_ID')).makeCopy('สำรอง ' + ts + ' — ' + label, autoFolder_());
  return { id: f.getId(), name: f.getName() };
}
function guardCpac_(who) {
  if (who.role !== 'cpac') return null;
  if (prop_('LAST_ROLE') === 'cpac') return null;
  const last = prop_('LAST_ROLE') || '-';
  return snapshot_('ก่อน CPAC แก้ไข (ครั้งก่อนแก้โดย ' + (ROLE_NAME[last] || last) + ')');
}
function listBackups_() {
  const out = [];
  const it = autoFolder_().getFiles();
  while (it.hasNext()) { const f = it.next(); if (!f.isTrashed()) out.push({ id: f.getId(), name: f.getName(), created: f.getDateCreated().toISOString() }); }
  out.sort(function (a, b) { return a.created < b.created ? 1 : -1; });
  return { backups: out };
}
function restoreBackup_(id, who) {
  const src = DriveApp.getFileById(id);
  const parents = src.getParents();
  let inAuto = false; const af = autoFolder_().getId();
  while (parents.hasNext()) if (parents.next().getId() === af) inAuto = true;
  if (!inAuto) throw new Error('not-a-backup');
  const before = snapshot_('ก่อนย้อนกลับโดย ' + who.name);
  const ssrc = SpreadsheetApp.openById(id).getSheetByName(SHEET_NAME);
  const vals = ssrc.getDataRange().getValues();
  const sh = sheet_();
  sh.clearContents();
  sh.getRange(1, 1, vals.length, vals[0].length).setNumberFormat('@').setValues(vals);
  bump_();
  return { restored: vals.length - 1, safety: before };
}

// ---------- รุ่นข้อมูล + แคช ----------
// รุ่นข้อมูล = ตัวนับการเขียนผ่านเว็บ + เวลาแก้ไขล่าสุดของชีต (จับการแก้ในชีตโดยตรงได้ด้วย)
function rev_() {
  let lu = 0;
  try { lu = DriveApp.getFileById(prop_('SHEET_ID')).getLastUpdated().getTime(); } catch (e) {}
  return (prop_('REV') || '1') + '.' + lu;
}
function bump_() { props_().setProperty('REV', String(Number(prop_('REV') || 1) + 1)); return rev_(); }
function metaRevs_() { const s = prop_('META_REVS'); return s ? JSON.parse(s) : {}; }

function allJson_() {
  const r = rev_();
  const cache = CacheService.getScriptCache();
  const n = Number(cache.get('all_' + r + '_n') || 0);
  if (n) {
    const keys = []; for (let i = 0; i < n; i++) keys.push('all_' + r + '_' + i);
    const got = cache.getAll(keys);
    if (Object.keys(got).length === n) return keys.map(function (k) { return got[k]; }).join('');
  }
  const s = JSON.stringify({ ok: true, rev: r, metaRevs: metaRevs_(), tags: readTags_() });
  try {
    const parts = {}; let i = 0;
    for (let o = 0; o < s.length; o += CHUNK) parts['all_' + r + '_' + (i++)] = s.slice(o, o + CHUNK);
    parts['all_' + r + '_n'] = String(i);
    cache.putAll(parts, 21600);
  } catch (err) { /* แคชไม่ได้ก็ส่งตรง */ }
  return s;
}

// ---------- แท็บ tags ----------
function sheet_() { return SpreadsheetApp.openById(prop_('SHEET_ID')).getSheetByName(SHEET_NAME); }

function header_(sh) {
  const h = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
  const miss = COLS.filter(function (c) { return h.indexOf(c) < 0; });
  if (miss.length) {
    const r = sh.getRange(1, h.length + 1, 1, miss.length);
    r.setValues([miss]).setFontWeight('bold').setBackground('#f3f3f3');
    sh.getRange(2, h.length + 1, Math.max(1, sh.getMaxRows() - 1), miss.length).setNumberFormat('@');
    return h.concat(miss);
  }
  return h;
}

function rowToTag_(h, row) {
  const t = {}; let extra = null;
  for (let i = 0; i < h.length; i++) {
    const k = h[i]; let v = row[i];
    if (!k || v === '' || v === null) continue;
    v = String(v);
    if (k === 'doc') { t._doc = v; continue; }
    if (JSONC[k]) { try { v = JSON.parse(v); } catch (e) { continue; } if (k === 'extra') { extra = v; continue; } }
    else if (NUM[k]) { const n = Number(v); if (!isFinite(n)) continue; v = n; }
    else if (BOOL[k]) v = /^(true|1|yes|ใช่)$/i.test(v);
    t[k] = v;
  }
  if (extra && typeof extra === 'object') for (const k in extra) if (!(k in t)) t[k] = extra[k];
  return t;
}

function tagToRow_(h, t) {
  const extra = {};
  for (const k in t) if (k !== '_doc' && k.charAt(0) !== '_' && k !== 'photos' && COLS.indexOf(k) < 0 && t[k] !== undefined) extra[k] = t[k];
  return h.map(function (k) {
    if (k === 'doc') return t._doc || '';
    if (k === 'extra') return Object.keys(extra).length ? JSON.stringify(extra) : '';
    const v = t[k];
    if (v === undefined || v === null) return '';
    if (JSONC[k] || typeof v === 'object') return JSON.stringify(v);
    return String(v);
  });
}

function readTags_() {
  const sh = sheet_();
  const last = sh.getLastRow();
  if (last < 2) return [];
  const h = header_(sh);
  const vals = sh.getRange(2, 1, last - 1, h.length).getValues();
  const out = [];
  for (let i = 0; i < vals.length; i++) { const t = rowToTag_(h, vals[i]); if (t._doc && t.id) out.push(t); }
  return out;
}

function saveTags_(tags, who) {
  const sh = sheet_();
  const h = header_(sh);
  const last = sh.getLastRow();
  const all = last > 1 ? sh.getRange(2, 1, last - 1, h.length).getValues() : [];
  const idx = {}; all.forEach(function (r, i) { if (r[0]) idx[String(r[0])] = i; });
  const ci = function (k) { return h.indexOf(k); };
  const now = new Date().toISOString();
  const append = [];
  tags.forEach(function (t) {
    if (!t || !t._doc) return;
    t.serverUpdatedAt = now;
    t.updatedBy = who.name; t.updatedRole = who.role;
    const i = idx[t._doc];
    if (i !== undefined) {
      const old = all[i];
      // ค่าที่ระบบเป็นผู้ดูแล: จำนวน/ขนาดรูป และผู้สร้าง — ไม่ให้ค่าที่ส่งมาทับ
      PHOTO_FIELDS.concat(['createdRole']).forEach(function (k) { const v = old[ci(k)]; if (v !== '' && v !== null) t[k] = NUM[k] ? Number(v) : String(v); else delete t[k]; });
      sh.getRange(i + 2, 1, 1, h.length).setValues([tagToRow_(h, t)]);
    } else {
      t.createdRole = who.role;
      PHOTO_FIELDS.forEach(function (k) { if (t[k] === undefined) t[k] = 0; });
      append.push(tagToRow_(h, t));
    }
  });
  if (append.length) {
    const r0 = sh.getLastRow() + 1;
    const rng = sh.getRange(r0, 1, append.length, h.length);
    rng.setNumberFormat('@'); rng.setValues(append);
  }
  return { saved: tags.length, rev: bump_() };
}

function deleteTags_(docList, who) {
  const sh = sheet_();
  const h = header_(sh);
  const last = sh.getLastRow();
  if (last < 2 || !docList.length) return { deleted: 0, rev: rev_() };
  const want = {}; docList.forEach(function (d) { want[String(d)] = 1; });
  const vals = sh.getRange(2, 1, last - 1, h.length).getValues();
  const cr = h.indexOf('createdRole');
  const rows = [], refused = [];
  vals.forEach(function (r, i) {
    const d = String(r[0]);
    if (!want[d]) return;
    if (who.role === 'cpac' && String(r[cr]) !== 'cpac') { refused.push(d); return; } // CPAC ลบได้เฉพาะรายการที่ CPAC สร้างเอง
    rows.push(i + 2);
  });
  rows.sort(function (a, b) { return b - a; });
  let i = 0;
  while (i < rows.length) {
    let j = i; while (j + 1 < rows.length && rows[j + 1] === rows[j] - 1) j++;
    sh.deleteRows(rows[j], j - i + 1);
    i = j + 1;
  }
  const pf = DriveApp.getFolderById(prop_('PHOTO_ID'));
  docList.forEach(function (d) { if (refused.indexOf(String(d)) >= 0) return; const it = pf.getFoldersByName(String(d)); while (it.hasNext()) it.next().setTrashed(true); });
  return { deleted: rows.length, refused: refused, rev: bump_() };
}

// ---------- meta (กริด / จุด save) ----------
function metaFolder_() { return DriveApp.getFolderById(prop_('META_ID')); }
function metaFile_(name) { const it = metaFolder_().getFilesByName(name + '.json'); return it.hasNext() ? it.next() : null; }

function readMetas_(names) {
  const o = {};
  names.forEach(function (n) {
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(n)) return;
    const f = metaFile_(n);
    o[n] = f ? JSON.parse(f.getBlob().getDataAsString('UTF-8')) : null;
  });
  return o;
}

function setMeta_(name, data, by) {
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(String(name))) throw new Error('bad-meta-name');
  const now = new Date().toISOString();
  const d = Object.assign({}, data || {}, { updatedBy: by || '-', serverUpdatedAt: now });
  const s = JSON.stringify(d);
  const f = metaFile_(name);
  if (f) f.setContent(s); else metaFolder_().createFile(name + '.json', s, 'application/json');
  const mr = metaRevs_(); mr[name] = now; props_().setProperty('META_REVS', JSON.stringify(mr));
  return { metaRev: now };
}

// ---------- รูปถ่าย ----------
function photoRoot_() { return DriveApp.getFolderById(prop_('PHOTO_ID')); }
function docFolder_(doc, create) {
  const pf = photoRoot_();
  const it = pf.getFoldersByName(String(doc));
  if (it.hasNext()) return it.next();
  return create ? pf.createFolder(String(doc)) : null;
}
function groupFolder_(doc, group, create) {
  const f = docFolder_(doc, create);
  if (!f) return null;
  if (group !== 'after') return f;
  const it = f.getFoldersByName('after');
  if (it.hasNext()) return it.next();
  return create ? f.createFolder('after') : null;
}
function listFiles_(folder) {
  const files = []; if (!folder) return files;
  const fi = folder.getFiles();
  while (fi.hasNext()) { const f = fi.next(); if (!f.isTrashed()) files.push(f); }
  files.sort(function (a, b) { return a.getName() < b.getName() ? -1 : 1; });
  return files;
}
function saveDataUrls_(folder, photos, startIdx, prefix) {
  let n = 0;
  photos.forEach(function (p, i) {
    const m = /^data:([^;]+);base64,(.*)$/.exec(p || '');
    if (!m) return;
    const ext = m[1].indexOf('png') >= 0 ? 'png' : 'jpg';
    folder.createFile(Utilities.newBlob(Utilities.base64Decode(m[2]), m[1], prefix + ('00' + (startIdx + i)).slice(-3) + '_' + Date.now() + '.' + ext));
    n++;
  });
  return n;
}

// เดิม: แทนที่รูปทั้งชุด (ใช้กับงานนำเข้าจากรายงาน)
function setPhotos_(doc, photos, fresh) {
  const pf = photoRoot_();
  let f;
  if (fresh) f = pf.createFolder(String(doc)); // รายการใหม่ที่ยังไม่มีรูป: ข้ามการค้นหาเพื่อความเร็ว
  else {
    const it = pf.getFoldersByName(String(doc));
    f = it.hasNext() ? it.next() : pf.createFolder(String(doc));
    listFiles_(f).forEach(function (x) { x.setTrashed(true); });
  }
  photos.forEach(function (p, i) {
    const m = /^data:([^;]+);base64,(.*)$/.exec(p || '');
    if (!m) return;
    const ext = m[1].indexOf('png') >= 0 ? 'png' : 'jpg';
    f.createFile(Utilities.newBlob(Utilities.base64Decode(m[2]), m[1], 'p' + ('00' + i).slice(-3) + '.' + ext));
  });
  return { photos: photos.length };
}

function addPhotos_(doc, group, photos) {
  const g = group === 'after' ? 'after' : 'before';
  const f = groupFolder_(doc, g, true);
  const start = listFiles_(f).length;
  const n = saveDataUrls_(f, photos, start, g === 'after' ? 'a' : 'p');
  const info = updatePhotoInfo_([doc]);
  return { added: n, info: info[doc] };
}

// ลบรูป = ย้ายไปโฟลเดอร์ _deleted (กู้คืนได้) ไม่ลบทิ้งจริง
function deletePhotos_(doc, group, names) {
  const f = groupFolder_(doc, group === 'after' ? 'after' : 'before', false);
  if (!f) return { removed: 0 };
  const pf = photoRoot_();
  const dit = pf.getFoldersByName('_deleted');
  const del = dit.hasNext() ? dit.next() : pf.createFolder('_deleted');
  const want = {}; names.forEach(function (n) { want[n] = 1; });
  let n = 0;
  listFiles_(f).forEach(function (x) { if (want[x.getName()]) { x.setName(doc + '_' + (group || 'before') + '_' + x.getName()); x.moveTo(del); n++; } });
  const info = updatePhotoInfo_([doc]);
  return { removed: n, info: info[doc] };
}

function photoInfo_(doc) {
  const f = docFolder_(doc, false);
  if (!f) return { photoCount: 0, photoBytes: 0, photoAfterCount: 0, photoAfterBytes: 0 };
  const b = listFiles_(f);
  const ait = f.getFoldersByName('after');
  const a = ait.hasNext() ? listFiles_(ait.next()) : [];
  const sum = function (arr) { return arr.reduce(function (s, x) { return s + x.getSize(); }, 0); };
  return { photoCount: b.length, photoBytes: sum(b), photoAfterCount: a.length, photoAfterBytes: sum(a) };
}

// เขียนจำนวน/ขนาดรูปลงชีตโดยตรง
function updatePhotoInfo_(docs) {
  const sh = sheet_();
  const h = header_(sh);
  const last = sh.getLastRow();
  if (last < 2) return {};
  const col = sh.getRange(2, 1, last - 1, 1).getValues().map(function (r) { return String(r[0]); });
  const out = {};
  docs.forEach(function (d) {
    const i = col.indexOf(String(d));
    const info = photoInfo_(d);
    out[d] = info;
    if (i < 0) return;
    PHOTO_FIELDS.forEach(function (k) { sh.getRange(i + 2, h.indexOf(k) + 1).setValue(String(info[k])); });
  });
  bump_();
  return out;
}

// คำนวณจำนวน/ขนาดรูปของรายการเดิมทั้งหมด (ทำเป็นช่วง ๆ เพื่อไม่ให้เกินเวลา 6 นาที)
function backfillPhotoInfo_(offset, limit) {
  const sh = sheet_();
  const h = header_(sh);
  const last = sh.getLastRow();
  if (last < 2) return { done: true, next: 0 };
  const vals = sh.getRange(2, 1, last - 1, h.length).getValues();
  const end = Math.min(vals.length, offset + limit);
  const pf = photoRoot_();
  // จับโฟลเดอร์ทั้งหมดครั้งเดียว (เร็วกว่าค้นทีละชื่อ)
  const folders = {};
  const fit = pf.getFolders();
  while (fit.hasNext()) { const f = fit.next(); if (!folders[f.getName()]) folders[f.getName()] = f; }
  const cols = PHOTO_FIELDS.map(function (k) { return h.indexOf(k); });
  const block = [];
  for (let i = offset; i < end; i++) {
    const d = String(vals[i][0]);
    const f = folders[d];
    let info = { photoCount: 0, photoBytes: 0, photoAfterCount: 0, photoAfterBytes: 0 };
    if (f) {
      const b = listFiles_(f); const ait = f.getFoldersByName('after'); const a = ait.hasNext() ? listFiles_(ait.next()) : [];
      const sum = function (arr) { return arr.reduce(function (s, x) { return s + x.getSize(); }, 0); };
      info = { photoCount: b.length, photoBytes: sum(b), photoAfterCount: a.length, photoAfterBytes: sum(a) };
    }
    block.push(PHOTO_FIELDS.map(function (k) { return String(info[k]); }));
  }
  // คอลัมน์รูปอยู่ติดกันหรือไม่ก็ได้ — เขียนทีละคอลัมน์
  PHOTO_FIELDS.forEach(function (k, j) {
    if (!block.length) return;
    sh.getRange(offset + 2, cols[j] + 1, block.length, 1).setValues(block.map(function (r) { return [r[j]]; }));
  });
  bump_();
  return { done: end >= vals.length, next: end, total: vals.length };
}

function readPhotos_(doc, group) {
  const f = groupFolder_(doc, group === 'after' ? 'after' : 'before', false);
  return listFiles_(f).map(function (x) {
    const b = x.getBlob();
    return { name: x.getName(), url: 'data:' + b.getContentType() + ';base64,' + Utilities.base64Encode(b.getBytes()) };
  });
}

// ---------- ย้ายข้อมูลทั้งชุด ----------
function importAll_(body, who) {
  const bf = DriveApp.getFolderById(prop_('BACKUP_ID'));
  if (body.backup) bf.createFile('import-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json', JSON.stringify(body.backup), 'application/json');
  let res = {};
  if (body.tags && body.tags.length) res = saveTags_(body.tags, who);
  const metas = body.metas || {};
  Object.keys(metas).forEach(function (k) { if (metas[k] && typeof metas[k] === 'object') setMeta_(k, metas[k], metas[k].updatedBy); });
  return res;
}
