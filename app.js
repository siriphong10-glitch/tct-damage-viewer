import * as THREE from "./libs/three/three.module.js";
import * as G from "./grid.js?v=20261117b";

const C = window.APP_CONFIG;
const params = new URLSearchParams(location.search);
// สิทธิ์แก้ไขมาจากการล็อกอิน (ผู้ที่อยู่ในรายชื่อผู้แก้ไข)
let EDIT = false;
let store = null;               // Firebase store (หรือ null = อ่านจาก tags.json อย่างเดียว)
let auth = { user: null, email: "", isEditor: false, isOwner: false, editors: [] };
const photoCache = new Map();   // _doc -> { key, photos }
// ลิงก์แก้ไข: ...#edit=<รหัส> — จำรหัสไว้ในเครื่อง เพื่อให้เปิดครั้งต่อไปแก้ไขได้ทันที
const KEY_STORE = "dmgtags-editkey";
(() => {
  const m = /(?:^|[#&])edit=([A-Za-z0-9]+)/.exec(location.hash);
  if (m) { try { localStorage.setItem(KEY_STORE, m[1]); } catch (_) {} C.editKey = m[1]; }
  else { try { C.editKey = localStorage.getItem(KEY_STORE) || ""; } catch (_) {} }
  C.onAutoBackup = () => toast("ระบบสำรองโมเดลไว้ก่อนการแก้ไขครั้งนี้แล้ว (สำรองอัตโนมัติก่อนทีม CPAC แก้ไข)", 5000);
  C.onKeyRejected = () => {
    try { localStorage.removeItem(KEY_STORE); } catch (_) {}
    toast("ลิงก์แก้ไขนี้ใช้ไม่ได้แล้ว — เปิดดูได้อย่างเดียว", 6000);
  };
})();
addEventListener("hashchange", () => { if (/(?:^|[#&])edit=/.test(location.hash)) location.reload(); });
const shareUrl = () => { const u = new URL(location.href); u.search = ""; u.hash = ""; return u; };

// สถานะความเสียหาย: ระดับความรุนแรงตามรายงาน + ซ่อมแซมแล้ว (0 = รายงานไม่ระบุ)
const SEVERITY = [
  { key: 1, label: "เล็กน้อย", color: "#e3b341" },
  { key: 2, label: "ปานกลาง", color: "#f0883e" },
  { key: 3, label: "เร่งด่วน", color: "#f85149" },
  { key: 4, label: "ซ่อมแซมแล้ว", color: "#3fb950" },
  { key: 0, label: "ไม่ระบุ", color: "#8b949e" },
];
const REPAIRED = 4;
// ประเภทตามรายงาน (+ อื่น ๆ)
const DAMAGE_TYPES = [
  "เหล็กเสริมเป็นสนิม",
  "รอยแตกร้าวเนื่องจากอุณหภูมิ",
  "หลุดร่อนเป็นหลุม",
  "คานแตกร้าว",
  "พื้นแตกร้าว",
  "ผนังแตกร้าว",
  "ช่องว่างจากงานก่อสร้าง",
  "คราบหินปูน",
  "อื่น ๆ",
];
const isCrack = (type) => /แตกร้าว|รอยร้าว/.test(type || "");
const sev = (k) => SEVERITY.find((s) => s.key === Number(k)) || { label: "-", color: "#888" };
// ตั้งค่าเฉพาะอุปกรณ์นี้
const PREF = { autoPhotos: "dmgtags-autophotos", saver: "dmgtags-datasaver" };
const pref = (k) => { try { return localStorage.getItem(k) === "1"; } catch (_) { return false; } };
const setPref = (k, v) => { try { localStorage.setItem(k, v ? "1" : "0"); } catch (_) {} };
const kb = (b) => (b >= 1048576 ? (b / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round((b || 0) / 1024)) + " KB");

// ---------- state ----------
let data = { version: 1, project: C.projectTitle, tags: [] };
let origin = new THREE.Vector3(); // local origin for overlay geometry (precision)
let overlayGroup = null;
const overlays = new Map(); // id -> {group}
let activeId = null;
let draw = null; // {kind, points:[Vector3], line}
let panelMode = "";      // "detail" | "form" | "editors" | ""
let activeDoc = null;    // _doc ของรายการที่เปิดดูอยู่
let firstLoad = true;

// ---------- helpers ----------
const $id = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (n, d = 2) => (n === null || n === undefined || n === "" || isNaN(n) ? "-" : Number(n).toLocaleString("th-TH", { minimumFractionDigits: d, maximumFractionDigits: d }));
function toast(msg, ms = 2600) {
  const t = $id("toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), ms);
}
// เสนอรหัสถัดไปตามรูปแบบของรายการที่สร้างล่าสุด เช่น D-007 → D-008, C-12 → C-13
function nextId() {
  const last = [...data.tags].sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || ""))).pop();
  const m0 = last && /^(.*?)(\d+)$/.exec(last.id);
  const prefix = m0 ? m0[1] : "D-";
  const width = m0 ? m0[2].length : 3;
  let max = 0;
  for (const t of data.tags) {
    const m = /^(.*?)(\d+)$/.exec(t.id);
    if (m && m[1] === prefix) max = Math.max(max, +m[2]);
  }
  let n = max + 1, id;
  do { id = prefix + String(n++).padStart(width, "0"); } while (data.tags.some((t) => t.id === id));
  return id;
}
// เรียงรหัสแบบธรรมชาติ (D-2 มาก่อน D-10)
const byId = (a, b) => a.id.localeCompare(b.id, "th", { numeric: true, sensitivity: "base" });
function today() { const d = new Date(); return d.toISOString().slice(0, 10); }

// ---------- geometry ----------
// พื้นที่จริงของรูปหลายเหลี่ยมในสามมิติ (Newell) — ใช้ได้ทั้งพื้น ผนัง และผิวเอียง
export function polygonMetrics(pts) {
  const n = new THREE.Vector3();
  const c = new THREE.Vector3();
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    n.x += (a.y - b.y) * (a.z + b.z);
    n.y += (a.z - b.z) * (a.x + b.x);
    n.z += (a.x - b.x) * (a.y + b.y);
    c.add(a);
  }
  c.divideScalar(pts.length);
  const area = n.length() / 2;
  let perimeter = 0;
  for (let i = 0; i < pts.length; i++) perimeter += pts[i].distanceTo(pts[(i + 1) % pts.length]);
  const normal = n.lengthSq() > 0 ? n.clone().normalize() : new THREE.Vector3(0, 0, 1);
  // ฐานพิกัดบนระนาบ แล้วหาแกนหลักด้วย PCA เพื่อวัดความยาว/ความกว้าง
  const tmp = Math.abs(normal.z) < 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0);
  const u0 = new THREE.Vector3().crossVectors(tmp, normal).normalize();
  const v0 = new THREE.Vector3().crossVectors(normal, u0).normalize();
  const p2 = pts.map((p) => { const d = p.clone().sub(c); return [d.dot(u0), d.dot(v0)]; });
  let sxx = 0, syy = 0, sxy = 0;
  for (const [x, y] of p2) { sxx += x * x; syy += y * y; sxy += x * y; }
  const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const ax = [Math.cos(ang), Math.sin(ang)], ay = [-Math.sin(ang), Math.cos(ang)];
  let minA = Infinity, maxA = -Infinity, minB = Infinity, maxB = -Infinity;
  for (const [x, y] of p2) {
    const a = x * ax[0] + y * ax[1], b = x * ay[0] + y * ay[1];
    minA = Math.min(minA, a); maxA = Math.max(maxA, a); minB = Math.min(minB, b); maxB = Math.max(maxB, b);
  }
  const L = maxA - minA, W = maxB - minB;
  const tilt = Math.acos(Math.min(1, Math.abs(normal.z))) * 180 / Math.PI; // 0 = แนวราบ, 90 = แนวดิ่ง
  return { area, perimeter, length: Math.max(L, W), width: Math.min(L, W), centroid: c, normal, p2, tilt };
}

// ---------- viewer ----------
const viewer = new Potree.Viewer($id("potree_render_area"));
window.viewer = viewer;
viewer.setEDLEnabled(false);
viewer.setFOV(60);
viewer.setBackground("gradient");
const coarse = matchMedia("(pointer:coarse)").matches;
const applyBudget = () => viewer.setPointBudget(pref(PREF.saver) ? (C.pointBudgetSaver || 300000) : (coarse ? C.pointBudgetMobile : C.pointBudgetDesktop));
applyBudget();
viewer.setMinNodeSize(30);

$id("projTitle").textContent = C.projectTitle;
document.title = C.projectTitle;
function applyAuth() {
  EDIT = !!auth.isEditor;
  $id("modeBadge").hidden = !EDIT;
  if (!draw) $id("editbar").hidden = !EDIT;
  const b = $id("btnLogin");
  $id("menuShare").hidden = !EDIT; $id("menuTools").hidden = !EDIT;
  if (store && store.kind === "gas") {
    const staff = EDIT && auth.role !== "cpac";
    // เมนูที่ลบ/ย้อน/นำเข้าข้อมูลจำนวนมาก: เฉพาะเจ้าของและทีม
    document.querySelectorAll("[data-staff]").forEach((el) => (el.hidden = !staff));
    b.hidden = false; $id("menuEditors").hidden = true;
    b.textContent = EDIT ? `แก้ไขในนาม ${auth.name || ""} ▾` : "🔑 เข้าสู่โหมดแก้ไข";
    b.title = EDIT ? "กดเพื่อออกจากโหมดแก้ไข" : "ใส่รหัสเพื่อแก้ไขข้อมูล";
    if (panelMode === "detail" && activeDoc) { const t = data.tags.find((x) => x._doc === activeDoc); if (t) showDetail(t.id); }
    renderList(); return;
  }
  if (!store || (!params.has("admin") && !(auth.user && !auth.user.isAnonymous))) { b.hidden = true; $id("menuEditors").hidden = true; renderList(); return; }
  b.hidden = false;
  if (!auth.user || auth.user.isAnonymous) { b.textContent = "เข้าสู่ระบบ"; b.title = "เข้าสู่ระบบเพื่อแก้ไข (เฉพาะผู้ที่ได้รับสิทธิ์)"; }
  else { b.textContent = auth.email.split("@")[0] + (EDIT ? "" : " (ดูอย่างเดียว)"); b.title = auth.email + " — กดเพื่อดูตัวเลือก"; }
  $id("menuEditors").hidden = !auth.isOwner;
  if (panelMode === "detail" && activeDoc) { const t = data.tags.find((x) => x._doc === activeDoc); if (t) showDetail(t.id); }
  renderList();
}

Potree.loadPointCloud(C.pointCloudUrl, "cloud", (e) => {
  const pc = e.pointcloud;
  viewer.scene.addPointCloud(pc);
  const m = pc.material;
  m.size = 1;
  m.pointSizeType = Potree.PointSizeType.ADAPTIVE;
  try { m.activeAttributeName = "rgba"; } catch (_) {}
  origin.copy(pc.position);
  overlayGroup = new THREE.Group();
  overlayGroup.position.copy(origin);
  viewer.scene.scene.add(overlayGroup);

  const sv = C.startView;
  if (sv && params.get("tag") == null) {
    viewer.scene.view.position.set(sv.x, sv.y, sv.z);
    viewer.scene.view.yaw = sv.yaw; viewer.scene.view.pitch = sv.pitch;
    viewer.scene.view.radius = 40;
  } else {
    viewer.fitToScreen();
  }
  $id("loading").hidden = true;
  loadTags();
});
setTimeout(() => { if (!$id("loading").hidden) $id("loading").textContent = "กำลังโหลดโมเดล… (ถ้านานผิดปกติ ให้ตรวจการเชื่อมต่ออินเทอร์เน็ต)"; }, 15000);

async function loadTags() {
  if (C.mockStore || C.gasUrl || C.firebase) {
    try {
      if (C.mockStore) store = (await import(C.mockStore)).createMockStore(C);
      else if (C.gasUrl) store = (await import("./libs/gas-store.js?v=20261128a")).createGasStore(C);
      else store = (await import("./libs/store.bundle.js")).createFirebaseStore(C);
    } catch (e) { console.error(e); store = null; toast("เชื่อมต่อฐานข้อมูลไม่ได้ — แสดงข้อมูลสำรอง", 5000); }
  }
  if (!store) {
    try { const r = await fetch(C.tagsUrl, { cache: "no-cache" }); if (r.ok) onTags(normalize(await r.json()).tags, {}); } catch (_) {}
    if (firstLoad) onTags([], {});
    applyAuth();
    return;
  }
  window.dmgStore = store; // สำหรับตรวจสอบระบบ
  store.onAuth((a) => { auth = a; applyAuth(); });
  store.subscribe(onTags, (e) => { console.error(e); setSync("err", "โหลดข้อมูลไม่ได้"); });
  if (store.subscribeMeta) store.subscribeMeta("grid", (m) => setGridMeta(m));
  // จุด save โหลดเมื่อเปิดแผงเท่านั้น (ไฟล์ละหลายร้อย KB)
  applyAuth();
}
let pendingTags = null, tagTimer = 0;
function onTags(tags, meta) {
  pendingTags = [tags, meta];
  if (tagTimer) return;
  tagTimer = setTimeout(() => { tagTimer = 0; const [a, b] = pendingTags; applyTags(a, b); }, firstLoad ? 0 : 250);
}
function applyTags(tags, meta) {
  data.tags = tags.filter((t) => t && t.id && Array.isArray(t.position)).sort(byId);
  rebuildAll();
  if (gridShown) drawGrid();
  if (store) {
    if (meta.pending) setSync("busy", "กำลังบันทึก…");
    else if (meta.fromCache && !navigator.onLine) setSync("off", "ออฟไลน์ — จะบันทึกขึ้นออนไลน์เมื่อมีสัญญาณ");
    else setSync("ok", EDIT ? "บันทึกออนไลน์แล้ว" : "ข้อมูลล่าสุด");
  }
  // อัปเดตรายละเอียดที่เปิดอยู่ ถ้ามีคนอื่นแก้
  if (panelMode === "detail" && activeDoc) {
    const t = data.tags.find((x) => x._doc === activeDoc);
    if (t) showDetail(t.id); else { closePanel(); toast("รายการที่เปิดอยู่ถูกลบแล้ว"); }
  }
  if (firstLoad) {
    firstLoad = false;
    if (innerWidth > 900 && data.tags.length) setListOpen(true);
    const tid = params.get("tag");
    if (tid) { const t = data.tags.find((x) => x.id === tid); if (t) { flyTo(t, false); showDetail(t.id); } else viewer.fitToScreen(); }
  }
}
function setSync(state, text) {
  const el = $id("syncState");
  el.hidden = false; el.dataset.state = state; el.textContent = text;
}
// บันทึก/ลบทีละมาก ๆ — ใช้คำสั่งแบบกลุ่มถ้าที่เก็บข้อมูลรองรับ
async function bulkSave(list, progress) {
  let done = 0, fail = 0;
  if (store.saveTags) {
    for (let i = 0; i < list.length; i += 100) {
      const part = list.slice(i, i + 100);
      try { await store.saveTags(part); done += part.length; }
      catch (e) { fail += part.length; if (e?.code === "permission-denied") { fail += list.length - i - part.length; progress?.(done, fail); break; } }
      progress?.(done, fail);
    }
    return { done, fail };
  }
  const queue = list.slice();
  const worker = async () => { while (queue.length) { const t = queue.shift(); try { await store.saveTag(t, null); done++; } catch (e) { fail++; if (e?.code === "permission-denied") queue.length = 0; } progress?.(done, fail); } };
  await Promise.all(Array.from({ length: 8 }, worker));
  return { done, fail };
}
async function bulkDelete(docs, progress) {
  let done = 0, fail = 0;
  if (store.deleteTags) {
    for (let i = 0; i < docs.length; i += 200) {
      const part = docs.slice(i, i + 200);
      try { await store.deleteTags(part); done += part.length; } catch (_) { fail += part.length; }
      progress?.(done, fail);
    }
    return { done, fail };
  }
  const queue = docs.slice();
  const worker = async () => { while (queue.length) { const d = queue.shift(); try { await store.deleteTag(d); done++; } catch (_) { fail++; } progress?.(done, fail); } };
  await Promise.all(Array.from({ length: 8 }, worker));
  return { done, fail };
}
function normalize(d) {
  if (Array.isArray(d)) d = { version: 1, tags: d };
  d.tags = (d.tags || []).filter((t) => t && t.id && t.position);
  d.project = d.project || C.projectTitle;
  return d;
}
// เขียนลงฐานข้อมูล — หน้าจอจะอัปเดตเองจากข้อมูลที่ซิงก์กลับมา
async function writeTag(t, photos) {
  try { await store.saveTag(t, photos); }
  catch (e) { console.error(e); toast(e?.code === "permission-denied" ? "บันทึกไม่สำเร็จ: บัญชีนี้ไม่มีสิทธิ์แก้ไข" : "บันทึกไม่สำเร็จ: " + (e?.message || e), 6000); throw e; }
}
// โหลดรูปของรายการ (group: "before" | "after") → [{name, url}] — จำไว้ในหน้าจนกว่ารูปจะเปลี่ยน
async function getPhotoSet(t, group = "before") {
  const n = group === "after" ? t.photoAfterCount : t.photoCount;
  if (!t._doc || !store || !n) return group === "before" ? (t.photos || []).map((u) => ({ name: "", url: u })) : [];
  const key = t._doc + "|" + group;
  const sig = n + "|" + ((group === "after" ? t.photoAfterBytes : t.photoBytes) || "") + "|" + (t.updatedAt || "");
  const c = photoCache.get(key);
  if (c && c.sig === sig) return c.photos;
  const photos = await store.loadPhotos(t._doc, group);
  photoCache.set(key, { sig, photos });
  return photos;
}
async function getPhotos(t) { return (await getPhotoSet(t, "before")).map((p) => p.url); }

// ---------- overlay geometry ----------
// ให้พื้นที่ที่วาดถูกบังโดยผิวโมเดลที่อยู่ด้านหน้า (ไม่โปร่งแสง)
// ดึงเข้าหากล้องเล็กน้อย (0.4% ของระยะ) เพื่อไม่ให้จุดของผิวเดียวกันบังตัวเอง
const DEPTH_PULL = 0.004;
function occludable(mat) {
  mat.depthTest = true;
  mat.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader.replace("#include <project_vertex>",
      `vec4 mvPosition = modelViewMatrix * vec4( transformed, 1.0 );
       mvPosition.xyz *= ${(1 - DEPTH_PULL).toFixed(4)};
       gl_Position = projectionMatrix * mvPosition;`);
  };
  return mat;
}
function toLocal(arr) { return new THREE.Vector3(arr[0], arr[1], arr[2]).sub(origin); }
function buildOverlay(t) {
  removeOverlay(t.id);
  if (t.kind !== "area" || !t.points || t.points.length < 3 || !overlayGroup) return;
  const color = new THREE.Color(sev(t.severity).color);
  const g = new THREE.Group();
  const loc = t.points.map(toLocal);
  const lineGeo = new THREE.BufferGeometry().setFromPoints([...loc, loc[0]]);
  const line = t.rangeBox
    ? new THREE.Line(lineGeo, occludable(new THREE.LineDashedMaterial({ color, transparent: true, dashSize: 1.2, gapSize: 0.8 })))
    : new THREE.Line(lineGeo, occludable(new THREE.LineBasicMaterial({ color, transparent: true })));
  if (t.rangeBox) line.computeLineDistances();
  line.renderOrder = 10;
  g.add(line);
  const mtr = polygonMetrics(t.points.map((p) => new THREE.Vector3(...p)));
  const contour = mtr.p2.map(([x, y]) => new THREE.Vector2(x, y));
  let tris = [];
  try { tris = THREE.ShapeUtils.triangulateShape(contour, []); } catch (_) {}
  if (tris.length) {
    const pos = [];
    for (const tri of tris) for (const i of tri) pos.push(loc[i].x, loc[i].y, loc[i].z);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    const mesh = new THREE.Mesh(geo, occludable(new THREE.MeshBasicMaterial({ color, transparent: true, opacity: t.rangeBox ? 0.12 : 0.28, side: THREE.DoubleSide, depthWrite: false })));
    mesh.renderOrder = 9;
    g.add(mesh);
  }
  overlayGroup.add(g);
  overlays.set(t.id, g);
}
function removeOverlay(id) {
  const g = overlays.get(id);
  if (g) { overlayGroup.remove(g); g.traverse((o) => { o.geometry?.dispose(); o.material?.dispose(); }); overlays.delete(id); }
}
function shownOnModel(t) {
  const ft = $id("fType").value, fs = $id("fSev").value, fsf = $id("fSurf").value;
  return (!ft || t.type === ft) && (fs === "" || Number(t.severity ?? 0) === +fs) && (!fsf || (fsf === "check" ? !!t.needsReview : (t.surface || "manual") === fsf));
}
function rebuildAll() {
  refreshOcclusion();
  for (const id of [...overlays.keys()]) removeOverlay(id);
  data.tags.filter(shownOnModel).forEach(buildOverlay);
  renderLabels(true);
  $id("tagCount").textContent = data.tags.length;
  renderList();
}

// ---------- labels (HTML overlay) ----------
const labelEls = new Map();
function renderLabels(rebuild = false) {
  const host = $id("labels");
  if (rebuild) {
    host.innerHTML = ""; labelEls.clear();
    for (const t of data.tags) {
      if (!shownOnModel(t)) continue;
      const el = document.createElement("div");
      el.className = "tag-label";
      if (t.approx) el.classList.add("approx");
      if (t.needsReview) el.classList.add("check");
      el.innerHTML = `<span class="chip" style="background:${sev(t.severity).color}">${esc(t.id)}${t.needsReview ? " ?" : ""}</span><span class="stem"></span><span class="pin"></span>`;
      el.addEventListener("click", (ev) => { ev.stopPropagation(); showDetail(t.id); });
      host.appendChild(el); labelEls.set(t.id, el);
    }
    draw?.vertexEls?.forEach((v) => host.appendChild(v));
  }
}
const _v = new THREE.Vector3();
function project(arr, cam, w, h) {
  _v.set(arr[0], arr[1], arr[2]);
  _v.applyMatrix4({ elements: cam.matrixWorldInverse.elements }).applyMatrix4({ elements: cam.projectionMatrix.elements });
  return { x: (_v.x * 0.5 + 0.5) * w, y: (-_v.y * 0.5 + 0.5) * h, vis: _v.z < 1 && _v.z > -1 };
}
// ---------- occlusion (ซ่อนป้ายที่อยู่หลังผิวโมเดล) ----------
// ยิงตรวจจากกล้องไปยังตำแหน่งป้าย ถ้าเจอผิวโมเดลก่อนถึงป้ายเกินค่าเผื่อ = ป้ายถูกบัง
const occluded = new Map();      // id -> true/false
let occQueue = [];
let lastCamKey = "", camStillSince = 0, occDoneFor = "";
const _ray = new THREE.Raycaster();
function pickAt(x, y, win) {
  const cam = viewer.scene.getActiveCamera();
  const el = viewer.renderer.domElement;
  _ray.setFromCamera({ x: (x / el.clientWidth) * 2 - 1, y: -(y / el.clientHeight) * 2 + 1 }, cam);
  let best = null;
  for (const pc of viewer.scene.pointclouds) {
    const pt = pc.pick(viewer, cam, _ray.ray, { x, y: el.clientHeight - y, pickWindowSize: win, pickClipped: true });
    if (!pt) continue;
    const d = cam.position.distanceTo(pt.position);
    if (!best || d < best) best = d;
  }
  return best;
}
function testOcclusion(t, cam, w, h) {
  const p = project(t.position, cam, w, h);
  if (!p.vis || p.x < 0 || p.y < 0 || p.x > w || p.y > h) return false;
  const tagDist = cam.position.distanceTo(_v.set(...t.position));
  const hit = pickAt(p.x, p.y, 9);
  if (hit == null) return false;
  const tol = Math.max(0.2, 0.015 * tagDist);
  return hit < tagDist - tol;
}
function updateOcclusion(cam, w, h) {
  const e = cam.matrixWorld.elements;
  const key = e.map((v) => v.toFixed(3)).join(",") + w + "x" + h;
  const now = performance.now();
  if (key !== lastCamKey) { lastCamKey = key; camStillSince = now; occQueue = []; return; }
  // ตรวจเมื่อกล้องหยุดนิ่ง แล้วตรวจซ้ำอีกครั้งหลังโมเดลโหลดรายละเอียดเพิ่ม
  const stage = now - camStillSince > 1500 ? "2" : now - camStillSince > 120 ? "1" : "";
  if (stage && occDoneFor !== key + stage && !occQueue.length) { occDoneFor = key + stage; occQueue = data.tags.filter((t) => labelEls.has(t.id)).map((t) => t.id); }
  for (let i = 0; i < 4 && occQueue.length; i++) {
    const t = data.tags.find((x) => x.id === occQueue.shift());
    if (t) occluded.set(t.id, testOcclusion(t, cam, w, h));
  }
}
function refreshOcclusion() { occDoneFor = ""; occQueue = []; }

function tick() {
  const cam = viewer.scene.getActiveCamera();
  const host = $id("labels");
  const w = host.clientWidth, h = host.clientHeight;
  if (cam && cam.matrixWorldInverse) {
    if (viewer.scene.pointclouds.length && data.tags.length) { try { updateOcclusion(cam, w, h); } catch (_) {} }
    for (const t of data.tags) {
      const el = labelEls.get(t.id); if (!el) continue;
      const p = project(t.position, cam, w, h);
      el.style.display = p.vis ? "" : "none";
      el.style.left = p.x + "px"; el.style.top = p.y + "px";
      el.classList.toggle("active", t.id === activeId);
      el.classList.toggle("occluded", !!occluded.get(t.id) && t.id !== activeId);
      // หมุดตำแหน่งโดยประมาณ (ใต้ท่า) ที่อยู่ไกล แสดงเป็นจุดเล็ก เพื่อไม่ให้ป้ายรก
      if (t.approx && t.kind === "pin") el.classList.toggle("far", cam.position.distanceTo(_v.set(...t.position)) > 30 && t.id !== activeId);
    }
    for (const g of gridLabelEls) { const p = project(g.p, cam, w, h); g.el.style.display = p.vis ? "" : "none"; g.el.style.left = p.x + "px"; g.el.style.top = p.y + "px"; }
    if (draw) draw.points.forEach((pt, i) => {
      const el = draw.vertexEls[i]; const p = project([pt.x, pt.y, pt.z], cam, w, h);
      el.style.display = p.vis ? "" : "none"; el.style.left = p.x + "px"; el.style.top = p.y + "px";
    });
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);

// ---------- camera ----------
function flyTo(t, animate = true) {
  const target = new THREE.Vector3(...t.position);
  let camPos = t.camera?.position ? new THREE.Vector3(...t.camera.position) : null;
  if (!camPos) {
    const v = viewer.scene.view;
    const dir = target.clone().sub(v.position).normalize();
    camPos = target.clone().sub(dir.multiplyScalar(12));
  }
  if (animate && Potree.Utils.moveTo) Potree.Utils.moveTo(viewer.scene, camPos, target);
  else { viewer.scene.view.position.copy(camPos); viewer.scene.view.lookAt(target); }
}

// ---------- picking / drawing ----------
const canvas = viewer.renderer.domElement;
let down = null;
canvas.addEventListener("pointerdown", (e) => { down = { x: e.clientX, y: e.clientY, t: performance.now() }; });
canvas.addEventListener("pointerup", (e) => {
  if (!down) return;
  const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
  const quick = performance.now() - down.t < 500;
  down = null;
  if (!draw || moved > 6 || !quick) return;
  const rect = canvas.getBoundingClientRect();
  const mouse = { x: e.clientX - rect.left, y: e.clientY - rect.top };
  const hit = Potree.Utils.getMousePointCloudIntersection(mouse, viewer.scene.getActiveCamera(), viewer, viewer.scene.pointclouds, { pickClipped: true });
  if (!hit) { toast("ไม่พบจุดของโมเดลตรงนั้น ลองแตะใหม่"); return; }
  addDrawPoint(new THREE.Vector3(hit.location.x, hit.location.y, hit.location.z));
});

function startDraw(kind) {
  closePanel(); hideMenus();
  cancelDraw();
  draw = { kind, points: [], vertexEls: [], line: null };
  $id("editbar").hidden = true; $id("drawbar").hidden = false;
  $id("btnUndoPt").hidden = kind !== "area";
  $id("btnFinish").hidden = kind !== "area";
  $id("drawHint").textContent = kind === "pin" ? "แตะตำแหน่งความเสียหายบนโมเดล" : kind === "gridpt" ? "แตะจุดตัดกริดบนโมเดล (เช่น มุมเสา/รอยต่อแผ่นพื้น)" : "แตะมุมของพื้นที่ทีละจุด (อย่างน้อย 3 จุด) แล้วกด เสร็จ";
}
function pickPoint(hint, cb) {
  startDraw("gridpt"); draw.onPick = cb; $id("drawHint").textContent = hint;
}
function addDrawPoint(p) {
  if (draw.kind === "gridpt") { const cb = draw.onPick; cancelDraw(); cb([p.x, p.y, p.z]); return; }
  if (draw.kind === "pin") {
    const pos = [p.x, p.y, p.z];
    finishDraw({ position: pos });
    return;
  }
  draw.points.push(p);
  const el = document.createElement("div"); el.className = "draw-vertex";
  $id("labels").appendChild(el); draw.vertexEls.push(el);
  updateDrawLine();
  if (draw.points.length >= 3) {
    const m = polygonMetrics(draw.points);
    $id("drawHint").textContent = `${draw.points.length} จุด · พื้นที่ ≈ ${fmt(m.area)} ตร.ม.`;
  } else $id("drawHint").textContent = `${draw.points.length} จุด — แตะเพิ่มอีก`;
}
function updateDrawLine() {
  if (draw.line) { overlayGroup.remove(draw.line); draw.line.geometry.dispose(); draw.line = null; }
  if (draw.points.length < 2) return;
  const loc = draw.points.map((p) => p.clone().sub(origin));
  if (loc.length >= 3) loc.push(loc[0]);
  draw.line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(loc), new THREE.LineBasicMaterial({ color: 0x2f81f7, depthTest: false }));
  draw.line.renderOrder = 11;
  overlayGroup.add(draw.line);
}
function undoPoint() {
  if (!draw || !draw.points.length) return;
  draw.points.pop(); draw.vertexEls.pop()?.remove(); updateDrawLine();
  $id("drawHint").textContent = `${draw.points.length} จุด`;
}
function cancelDraw() {
  if (!draw) return;
  draw.vertexEls.forEach((e) => e.remove());
  if (draw.line) { overlayGroup.remove(draw.line); draw.line.geometry.dispose(); }
  draw = null;
  $id("drawbar").hidden = true; if (EDIT) $id("editbar").hidden = false;
}
function finishDraw(extra) {
  const v = viewer.scene.view;
  let t;
  if (draw.kind === "pin") {
    t = { kind: "pin", position: extra.position };
  } else {
    if (draw.points.length < 3) { toast("ต้องมีอย่างน้อย 3 จุด"); return; }
    const m = polygonMetrics(draw.points);
    t = {
      kind: "area",
      points: draw.points.map((p) => [r3(p.x), r3(p.y), r3(p.z)]),
      position: [r3(m.centroid.x), r3(m.centroid.y), r3(m.centroid.z)],
      area: r3(m.area), perimeter: r3(m.perimeter), length: r3(m.length), width: r3(m.width), tilt: Math.round(m.tilt),
    };
  }
  t.position = t.position.map(r3);
  t.camera = { position: [v.position.x, v.position.y, v.position.z].map(r3) };
  cancelDraw();
  showForm(null, t);
}
const r3 = (n) => Math.round(n * 1000) / 1000;

// ---------- panel ----------
function openPanel(title, html) {
  $id("panelTitle").textContent = title;
  $id("panelBody").innerHTML = html;
  $id("panel").hidden = false; $id("legend").hidden = true;
  document.body.classList.add("panel-open");
}
function closePanel() { $id("panel").hidden = true; document.body.classList.remove("panel-open"); activeId = null; activeDoc = null; panelMode = ""; renderList(); }

function showDetail(id) {
  const t = data.tags.find((x) => x.id === id); if (!t) return;
  activeId = id; activeDoc = t._doc || null; panelMode = "detail";
  renderList();
  const s = sev(t.severity);
  const rows = [
    ["ประเภท", esc(t.type)],
    ["สถานะความเสียหาย", `<span class="sev-pill" style="background:${s.color}">${s.label}</span>`
      + (Number(t.severity) === REPAIRED && t.severityBefore != null ? ` <span class="muted">ก่อนซ่อม: ${sev(t.severityBefore).label}</span>` : "")],
    ["ตำแหน่ง / องค์อาคาร", esc(t.element || "-")],
  ];
  if (t.reportArea != null) rows.push(["พื้นที่ตามรายงาน", `${fmt(t.reportArea)} ตร.ม.`]);
  if (t.gridText) rows.push(["ตำแหน่งตามรายงาน", `${t.surface === "under" ? "ใต้ท่า" : "ผิวบนท่า"} · Zone ${esc(t.zone || "-")} · Grid ${esc(t.gridText)}<br><span class="muted">${esc(t.locText || "")}</span>`]);
  if (t.posStatus) rows.push(["ที่มาของตำแหน่ง", POS_TEXT[t.posStatus] || esc(t.posStatus)]);
  else if (t.approx) rows.push(["ความแม่นตำแหน่ง", "โดยประมาณ — รายงานระบุได้ถึงระดับช่องกริด จุดในโมเดลไม่ใช่ตำแหน่งจริงของแผล"]);
  if (t.needsReview) rows.push(["⚠ ต้องตรวจตำแหน่ง", `<span class="warn-txt">${esc(t.posNote || "ยังไม่ชัวร์ว่าตำแหน่งถูกต้อง")}</span>`]);
  if (t.rangeBox) rows.push(["กรอบที่แสดง", `ขอบเขตช่วงกริดที่รายงานระบุ (${fmt(t.area)} ตร.ม.) ความเสียหายกระจายอยู่ภายในกรอบ ไม่ได้เต็มกรอบ`]);
  if (t.kind === "area" && !t.rangeBox) {
    rows.push(["พื้นที่ (วัดจากโมเดล)", `${fmt(t.area)} ตร.ม.`]);
    rows.push(["ขนาดโดยประมาณ", `${fmt(t.length)} × ${fmt(t.width)} ม.`]);
    rows.push(["เส้นรอบรูป", `${fmt(t.perimeter)} ม.`]);
    rows.push(["ลักษณะผิว", tiltText(t.tilt)]);
  }
  if (t.dimL || t.dimW || t.dimD) rows.push(["ขนาดที่วัดเพิ่ม", [t.dimL && `ยาว ${t.dimL} ม.`, t.dimW && `กว้าง ${t.dimW} ม.`, t.dimD && `ลึก ${t.dimD} มม.`].filter(Boolean).join(" · ")]);
  if (t.crackWidth) rows.push(["ความกว้างรอยร้าว", `${esc(t.crackWidth)} มม.`]);
  if (Number(t.severity) === REPAIRED || t.repairDate || t.repairMethod) {
    rows.push(["วันที่ซ่อม", esc(t.repairDate || "-")]);
    rows.push(["วิธีซ่อม / ผู้ดำเนินการ", esc(t.repairMethod || "-")]);
  }
  rows.push(["รายละเอียด", esc(t.description || "-")]);
  if (t.note) rows.push(["หมายเหตุ", esc(t.note)]);
  rows.push(["วันที่ตรวจ", esc(t.date || "-")]);
  rows.push(["ผู้ตรวจ", esc(t.inspector || "-")]);
  rows.push(["พิกัด (UTM 47N)", `E ${fmt(t.position[0], 3)}<br>N ${fmt(t.position[1], 3)}<br>Z ${fmt(t.position[2], 3)}`]);
  if (t.reportPage) rows.push(["อ้างอิง", `รายงาน CPAC หน้า ${esc(t.reportPage)}${t.repairStatus && t.repairStatus !== "-" ? " · สถานะ: " + esc(t.repairStatus) : ""}`]);
  if (t.updatedBy) rows.push(["แก้ไขล่าสุดโดย", esc(t.updatedBy) + (t.updatedAt ? `<br><span class="muted">${esc(new Date(t.updatedAt).toLocaleString("th-TH"))}</span>` : "")]);
  const nPhotos = t.photoCount ?? (t.photos || []).length, nAfter = t.photoAfterCount || 0;
  const sz = (b) => (b ? ` (~${kb(b)})` : "");
  rows.push(["รูปประกอบ", nPhotos || nAfter
    ? [nPhotos ? `ก่อนซ่อม ${nPhotos} รูป${sz(t.photoBytes)}` : "", nAfter ? `หลังซ่อม ${nAfter} รูป${sz(t.photoAfterBytes)}` : ""].filter(Boolean).join(" · ")
    : `<span class="muted">ไม่มีรูปประกอบ</span>`]);
  const photoBox = (g, n, label) => n ? `<div class="photo-group"><div class="pg-head"><b>${label}</b>
      <button class="btn small" data-pg="${g}">ดูรูป (${n})</button></div><div class="photos" id="dPhotos-${g}"></div></div>` : "";
  const photos = photoBox("before", nPhotos, nAfter ? "รูปก่อนซ่อม" : "รูปประกอบ") + photoBox("after", nAfter, "รูปหลังซ่อม");
  const html = `<dl class="kv">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>${photos}
    <div class="actions">
      <button class="btn" id="dFly">ไปที่ตำแหน่งนี้</button>
      <button class="btn" id="dLink">คัดลอกลิงก์</button>
      ${EDIT && t.kind !== "area" ? `<button class="btn" id="dMove">ย้ายหมุด</button>` : ""}
      ${EDIT && t.needsReview ? `<button class="btn" id="dOk">ยืนยันตำแหน่งนี้</button>` : ""}
      ${EDIT ? `<button class="btn primary" id="dEdit">แก้ไข</button>` : ""}
      ${EDIT && (auth.role !== "cpac" || t.createdRole === "cpac") ? `<button class="btn danger" id="dDel">ลบ</button>` : ""}
    </div>`;
  openPanel(`${t.id} · ${t.kind === "area" ? "พื้นที่ความเสียหาย" : "จุดความเสียหาย"}`, html);
  panelMode = "detail";
  $id("dFly").onclick = () => flyTo(t);
  $id("dLink").onclick = () => copyLink(t.id);
  // รูปโหลดเมื่อกด "ดูรูป" เท่านั้น (ประหยัดเน็ต) — เว้นแต่ตั้งค่าโหลดอัตโนมัติไว้ในอุปกรณ์นี้
  const showGroup = (g) => {
    const box = $id("dPhotos-" + g), btn = document.querySelector(`[data-pg="${g}"]`); if (!box) return;
    if (btn) { btn.disabled = true; btn.textContent = "กำลังโหลด…"; }
    getPhotoSet(t, g).then((ps) => {
      if (activeDoc !== (t._doc || null) || !$id("dPhotos-" + g)) return;
      box.innerHTML = ps.map((p, i) => `<img src="${p.url}" alt="รูปที่ ${i + 1}">`).join("") || `<span class="muted">ไม่พบรูป</span>`;
      box.querySelectorAll("img").forEach((img) => img.onclick = () => lightbox(img.src));
      if (btn) btn.remove();
    }).catch(() => { box.innerHTML = `<span class="muted">โหลดรูปไม่ได้</span>`; if (btn) { btn.disabled = false; btn.textContent = "ลองอีกครั้ง"; } });
  };
  document.querySelectorAll("#panelBody [data-pg]").forEach((b) => (b.onclick = () => showGroup(b.dataset.pg)));
  const cached = (g) => photoCache.has(t._doc + "|" + g);
  ["before", "after"].forEach((g) => { if (pref(PREF.autoPhotos) || cached(g)) showGroup(g); });
  if (EDIT) {
    if ($id("dMove")) $id("dMove").onclick = () => {
      pickPoint("แตะตำแหน่งใหม่ของหมุดบนโมเดล (ใต้ท่า: แตะที่ผิวคาน/พื้นด้านล่าง)", async (p) => {
        const now = new Date().toISOString();
        const nt = { ...t, position: p.map(r3), camera: { position: [p[0], p[1] - 10, p[2] + (t.surface === "under" ? -5 : 12)].map(r3) },
          posStatus: "manual", needsReview: false, posNote: "", approx: false, updatedAt: now };
        try { await writeTag(nt, null); toast(`ย้าย ${t.id} แล้ว`); showDetail(t.id); } catch (_) {}
      });
    };
    if ($id("dOk")) $id("dOk").onclick = async () => {
      const nt = { ...t, needsReview: false, posStatus: t.posStatus === "cell" ? "confirmed" : (t.posStatus || "confirmed"), posNote: "", updatedAt: new Date().toISOString() };
      try { await writeTag(nt, null); toast(`ยืนยันตำแหน่ง ${t.id} แล้ว`); } catch (_) {}
    };
    $id("dEdit").onclick = () => showForm(t.id);
    const del = $id("dDel");
    if (del) del.onclick = () => {
      if (del.dataset.armed) {
        closePanel();
        store.deleteTag(t._doc).then(() => toast(`ลบ ${t.id} แล้ว`), (e) => toast(e?.code === "permission-denied" ? "ลบไม่สำเร็จ: ไม่มีสิทธิ์" : "ลบไม่สำเร็จ", 5000));
      } else { del.dataset.armed = "1"; del.textContent = "กดอีกครั้งเพื่อยืนยันการลบ"; }
    };
  }
}
function tiltText(tilt) {
  if (tilt == null) return "-";
  if (tilt <= 15) return `แนวราบ (ทำมุม ${tilt}° กับแนวราบ)`;
  if (tilt >= 75) return `แนวดิ่ง (ทำมุม ${tilt}° กับแนวราบ)`;
  return `ผิวเอียง (ทำมุม ${tilt}° กับแนวราบ)`;
}
function copyLink(id) {
  const u = shareUrl(); u.searchParams.set("tag", id);
  const s = u.toString();
  (navigator.clipboard?.writeText(s) || Promise.reject()).then(() => toast("คัดลอกลิงก์แล้ว"), () => toast(s, 6000));
}
function copyText(s, msg) {
  (navigator.clipboard?.writeText(s) || Promise.reject()).then(() => toast(msg, 4000), () => toast(s, 8000));
}
function lightbox(src) {
  const lb = document.createElement("div"); lb.id = "lightbox"; lb.innerHTML = `<img src="${src}">`;
  lb.onclick = () => lb.remove(); document.body.appendChild(lb);
}

// ---------- form ----------
function showForm(id, draftTag) {
  const isNew = !id;
  const t = isNew ? { ...draftTag, id: nextId(), date: today(), photos: [] } : structuredClone(data.tags.find((x) => x.id === id));
  const oldId = isNew ? null : t.id;
  activeId = t.id; activeDoc = t._doc || null;
  // รูป: แยกชุดก่อนซ่อม/หลังซ่อม — รูปเดิมโหลดเมื่อกดเท่านั้น, รูปใหม่ต่อท้าย, รูปที่ลบย้ายไปถังเก็บ
  const ph = { before: { add: [], del: [], old: null }, after: { add: [], del: [], old: null } };
  const prevSev = Number(t.severity);
  delete t.photos;
  const opt = (arr, val) => (val && !arr.includes(val) ? [val, ...arr] : arr).map((a) => `<option ${a === val ? "selected" : ""}>${esc(a)}</option>`).join("");
  const sevOpt = SEVERITY.map((s) => `<option value="${s.key}" ${t.severity !== undefined && t.severity !== "" && Number(t.severity) === s.key ? "selected" : ""}>${s.label}</option>`).join("");
  const areaInfo = t.kind === "area"
    ? `<label>พื้นที่ (คำนวณจากโมเดล)</label><input value="${fmt(t.area)} ตร.ม. · ${fmt(t.length)} × ${fmt(t.width)} ม." disabled>
       <div class="auto">คำนวณบนระนาบของพื้นที่ที่วาด (${tiltText(t.tilt)}) จึงใช้ได้ทั้งพื้น ผนัง และผิวเอียง</div>` : "";
  const html = `<form class="form" id="tagForm" autocomplete="off">
    <label>รหัสความเสียหาย *</label>
    <input name="tagId" value="${esc(t.id)}" required maxlength="30" placeholder="เช่น D-001 หรือ C-12">
    <div class="auto" id="idMsg">ตั้งให้ตรงกับเลขรันในรายงานได้ ห้ามซ้ำกับรายการอื่น</div>
    <label>ประเภทความเสียหาย *</label>
    <select name="type" required><option value="">— เลือก —</option>${opt(DAMAGE_TYPES, t.type)}</select>
    <label>สถานะความเสียหาย *</label>
    <select name="severity" required><option value="">— เลือก —</option>${sevOpt}</select>
    <div id="repairBox" ${Number(t.severity) === REPAIRED ? "" : "hidden"}>
      <div class="row2">
        <div><label>วันที่ซ่อม</label><input type="date" name="repairDate" value="${esc(t.repairDate)}"></div>
        <div><label>ระดับก่อนซ่อม</label><input value="${t.severityBefore != null ? sev(t.severityBefore).label : (Number(t.severity) === REPAIRED ? "-" : "(บันทึกให้อัตโนมัติ)")}" disabled></div>
      </div>
      <label>วิธีซ่อม / ผู้ดำเนินการ</label>
      <input name="repairMethod" value="${esc(t.repairMethod)}" placeholder="เช่น ซ่อมด้วย Polymer Mortar — ผู้รับเหมา ก">
    </div>
    <label>ตำแหน่ง / องค์อาคาร</label>
    <input name="element" value="${esc(t.element)}" placeholder="เช่น คานท่าเทียบเรือ แนว B3, พื้นลานกองตู้">
    ${areaInfo}
    <label>ขนาดที่วัดเพิ่ม (ถ้ามี)</label>
    <div class="row3">
      <input name="dimL" inputmode="decimal" value="${esc(t.dimL)}" placeholder="ยาว (ม.)">
      <input name="dimW" inputmode="decimal" value="${esc(t.dimW)}" placeholder="กว้าง (ม.)">
      <input name="dimD" inputmode="decimal" value="${esc(t.dimD)}" placeholder="ลึก (มม.)">
    </div>
    <div id="crackRow" ${isCrack(t.type) ? "" : "hidden"}>
      <label>ความกว้างรอยร้าว (มม.)</label>
      <input name="crackWidth" inputmode="decimal" value="${esc(t.crackWidth)}" placeholder="เช่น 0.3">
    </div>
    <label>รายละเอียดความเสียหาย</label>
    <textarea name="description" placeholder="ลักษณะ รูปแบบ สาเหตุที่สันนิษฐาน">${esc(t.description)}</textarea>
    <label>หมายเหตุ</label>
    <textarea name="note" placeholder="ข้อเสนอแนะ หรือสิ่งที่ต้องตรวจเพิ่ม">${esc(t.note)}</textarea>
    <div class="row2">
      <div><label>วันที่ตรวจ</label><input type="date" name="date" value="${esc(t.date)}"></div>
      <div><label>ผู้ตรวจ</label><input name="inspector" value="${esc(t.inspector || lastInspector())}"></div>
    </div>
    <label id="lblBefore">${Number(t.severity) === REPAIRED ? "รูปก่อนซ่อม" : "รูปถ่าย"} (ไม่บังคับ)</label>
    <div class="photo-edit" data-g="before"></div>
    <div id="afterBox" ${Number(t.severity) === REPAIRED || t.photoAfterCount ? "" : "hidden"}>
      <label>รูปหลังซ่อม</label>
      <div class="photo-edit" data-g="after"></div>
    </div>
    <div class="actions">
      <button class="btn primary" type="submit">บันทึก</button>
      <button class="btn" type="button" id="fCancel">ยกเลิก</button>
    </div>
  </form>`;
  openPanel(isNew ? `เพิ่ม ${t.id}` : `แก้ไข ${t.id}`, html);
  panelMode = "form";
  const form = $id("tagForm");
  form.type.onchange = () => ($id("crackRow").hidden = !isCrack(form.type.value));
  const onSev = () => {
    const rep = Number(form.severity.value) === REPAIRED;
    $id("repairBox").hidden = !rep; $id("afterBox").hidden = !(rep || t.photoAfterCount);
    $id("lblBefore").textContent = (rep ? "รูปก่อนซ่อม" : "รูปถ่าย") + " (ไม่บังคับ)";
  };
  form.severity.addEventListener("change", onSev);
  const renderPh = (g) => {
    const box = form.querySelector(`.photo-edit[data-g="${g}"]`); const st = ph[g];
    const n = g === "after" ? (t.photoAfterCount || 0) : (t.photoCount || 0);
    const oldHtml = st.old
      ? st.old.filter((p) => !st.del.includes(p.name)).map((p) => `<div class="photo-wrap"><img src="${p.url}"><button type="button" class="btn rm" data-old="${esc(p.name)}">✕</button></div>`).join("")
      : (n ? `<button type="button" class="btn small" data-loadold="1">มีรูปเดิม ${n} รูป — กดเพื่อดู/ลบ</button>` : "");
    const newHtml = st.add.map((u, i) => `<div class="photo-wrap new"><img src="${u}"><button type="button" class="btn rm" data-new="${i}">✕</button></div>`).join("");
    box.innerHTML = `<div class="photos">${oldHtml}${newHtml}</div><input type="file" accept="image/*" multiple>${st.del.length ? `<div class="auto">จะลบรูปเดิม ${st.del.length} รูป (ย้ายไปถังเก็บ กู้คืนได้)</div>` : ""}`;
    box.querySelectorAll("[data-old]").forEach((b) => (b.onclick = () => { st.del.push(b.dataset.old); renderPh(g); }));
    box.querySelectorAll("[data-new]").forEach((b) => (b.onclick = () => { st.add.splice(+b.dataset.new, 1); renderPh(g); }));
    const lo = box.querySelector("[data-loadold]");
    if (lo) lo.onclick = async () => { lo.disabled = true; lo.textContent = "กำลังโหลด…"; try { st.old = await getPhotoSet(t, g); } catch (_) { toast("โหลดรูปเดิมไม่ได้"); st.old = null; } renderPh(g); };
    box.querySelector("input[type=file]").onchange = async (e) => {
      for (const f of e.target.files) { try { st.add.push(await resizeImage(f)); } catch (_) { toast("อ่านรูปไม่ได้: " + f.name); } }
      renderPh(g);
    };
  };
  renderPh("before"); renderPh("after");
  $id("fCancel").onclick = () => { if (isNew) closePanel(); else showDetail(t.id); };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    for (const k of ["type", "severity", "element", "dimL", "dimW", "dimD", "crackWidth", "description", "note", "date", "inspector", "repairDate", "repairMethod"]) t[k] = (fd.get(k) ?? "").toString().trim();
    t.severity = Number(t.severity);
    // เปลี่ยนเป็น "ซ่อมแซมแล้ว": เก็บระดับเดิมไว้
    if (t.severity === REPAIRED && prevSev !== REPAIRED && !isNew) t.severityBefore = Number.isFinite(prevSev) ? prevSev : 0;
    if (t.severity !== REPAIRED && !t.repairDate && !t.repairMethod) { delete t.repairDate; delete t.repairMethod; }
    const newId = (fd.get("tagId") ?? "").toString().trim();
    const idErr = !newId ? "กรุณาใส่รหัส"
      : /[?#&/\\"<>]/.test(newId) ? "รหัสห้ามมีอักขระ ? # & / \\ \" < >"
      : data.tags.some((x) => x.id.toLowerCase() === newId.toLowerCase() && x.id !== oldId) ? `รหัส ${newId} มีอยู่แล้ว`
      : "";
    if (idErr) { const m = $id("idMsg"); m.textContent = idErr; m.style.color = "#f85149"; form.tagId.focus(); return; }
    t.id = newId;
    if (!isCrack(t.type)) delete t.crackWidth;
    t.updatedAt = new Date().toISOString();
    if (isNew) { t.createdAt = t.updatedAt; t._doc = store.newId(); }
    try { localStorage.setItem("dmgtags-inspector", t.inspector); } catch (_) {}
    const btn = form.querySelector("button[type=submit]"); btn.disabled = true; btn.textContent = "กำลังบันทึก…";
    const photoOps = async () => {
      for (const g of ["before", "after"]) {
        const st = ph[g];
        if (st.del.length) await store.deletePhotos(t._doc, g, st.del);
        if (st.add.length) { toast(`กำลังอัปโหลดรูป${g === "after" ? "หลังซ่อม" : ""} ${st.add.length} รูป…`, 8000); await store.addPhotos(t._doc, g, st.add); }
        if (st.del.length || st.add.length) photoCache.delete(t._doc + "|" + g);
      }
    };
    const saving = writeTag({ ...t }, null).then(() => (store.addPhotos ? photoOps() : null));
    // แสดงผลทันที (ข้อมูลในเครื่องอัปเดตก่อน แล้วซิงก์ขึ้นออนไลน์ตามหลัง)
    activeDoc = t._doc; panelMode = "detail";
    setTimeout(() => { const nt = data.tags.find((x) => x._doc === t._doc); if (nt) showDetail(nt.id); }, 50);
    saving.then(() => toast(`บันทึก ${t.id} ออนไลน์แล้ว`), () => { if ($id("tagForm") === form) { btn.disabled = false; btn.textContent = "บันทึก"; } });
  };
}
function lastInspector() { try { return localStorage.getItem("dmgtags-inspector") || ""; } catch (_) { return ""; } }
// ย่อรูปให้ไม่เกิน ~800 KB ต่อรูป (ข้อจำกัดของฐานข้อมูล)
function resizeImage(file, max = 1600, q = 0.8) {
  return new Promise((res, rej) => {
    const img = new Image(); const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      let m = max, qq = q, out = "";
      for (let i = 0; i < 8; i++) {
        const s = Math.min(1, m / Math.max(img.width, img.height));
        const cv = document.createElement("canvas"); cv.width = Math.round(img.width * s); cv.height = Math.round(img.height * s);
        cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height);
        out = cv.toDataURL("image/jpeg", qq);
        if (out.length < 800000) break;
        if (qq > 0.6) qq -= 0.1; else m = Math.round(m * 0.8);
      }
      res(out);
    };
    img.onerror = rej; img.src = url;
  });
}

// ---------- list ----------
// แถบรายการด้านซ้าย — เปิดค้างไว้ได้ระหว่างดูรายละเอียดทางขวา
let listOpen = false;
function setListOpen(open) {
  listOpen = open;
  $id("listPanel").hidden = !open;
  document.body.classList.toggle("list-open", open);
  $id("btnList").classList.toggle("on", open);
  if (open) renderList();
}
function renderList() {
  if (!listOpen) return;
  const counts = SEVERITY.map((s) => `${s.label} ${data.tags.filter((t) => t.severity === s.key).length}`).join(" · ");
  const totalArea = data.tags.filter((t) => t.kind === "area").reduce((a, t) => a + (t.area || 0), 0);
  $id("listSummary").innerHTML = `ทั้งหมด ${data.tags.length} รายการ · ${counts}<br>พื้นที่ความเสียหายรวม ${fmt(totalArea)} ตร.ม.`;
  const items = [...data.tags].sort(byId).filter(shownOnModel);
  $id("listItems").innerHTML = items.length ? items.map((t) => `<div class="list-item${t.id === activeId ? " sel" : ""}" data-id="${esc(t.id)}">
      <span class="dot" style="background:${sev(t.severity).color};margin-top:4px"></span>
      <div><b>${esc(t.id)}</b> ${esc(t.type)}<div class="meta">${esc(t.element || "")}${t.kind === "area" ? ` · ${fmt(t.area)} ตร.ม.` : ""}${t.photoCount ? ` · รูป ${t.photoCount}` : ""}${t.photoAfterCount ? ` · หลังซ่อม ${t.photoAfterCount}` : ""}${t.needsReview ? ` · <span class="warn-txt">⚠ ตรวจตำแหน่ง</span>` : ""}</div></div>
    </div>`).join("") : `<p class="muted">${data.tags.length ? "ไม่มีรายการตามตัวกรอง" : (EDIT ? "ยังไม่มีรายการ — กด ＋ ปักหมุด หรือ ▱ วาดพื้นที่" : "ยังไม่มีรายการความเสียหาย")}</p>`;
  $id("listItems").querySelectorAll(".list-item").forEach((el) => el.onclick = () => {
    const t = data.tags.find((x) => x.id === el.dataset.id); flyTo(t); showDetail(t.id);
  });
  $id("listItems").querySelector(".sel")?.scrollIntoView({ block: "nearest" });
}
$id("fType").innerHTML = `<option value="">ทุกประเภท</option>${DAMAGE_TYPES.map((d) => `<option>${esc(d)}</option>`).join("")}`;
$id("fSev").innerHTML = `<option value="">ทุกสถานะ</option>${SEVERITY.map((s) => `<option value="${s.key}">${s.label}</option>`).join("")}`;
$id("fSurf").innerHTML = `<option value="">ทุกตำแหน่ง</option><option value="top">ผิวบนท่า</option><option value="under">ใต้ท่า</option><option value="manual">ปักเอง</option><option value="check">⚠ ตำแหน่งยังไม่ชัวร์</option>`;
$id("fType").onchange = $id("fSev").onchange = $id("fSurf").onchange = () => { rebuildAll(); };
$id("btnCloseList").onclick = () => setListOpen(false);

// ---------- files ----------
function download(name, text, type) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name;
  document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
async function exportJson(subset) {
  toast("กำลังรวบรวมข้อมูลและรูป…", 8000);
  const tags = [];
  for (const t of (subset || data.tags)) {
    const c = { ...t }; delete c._doc; delete c._pending; delete c.serverUpdatedAt;
    try { c.photos = await getPhotos(t); } catch (_) { c.photos = []; }
    tags.push(c);
  }
  download("tags-backup.json", JSON.stringify({ version: 1, project: C.projectTitle, exportedAt: new Date().toISOString(), tags }, null, 1), "application/json");
  toast("ดาวน์โหลดไฟล์สำรองแล้ว", 3000);
}
function exportCsv() {
  const head = ["รหัส", "ชนิด", "ประเภทความเสียหาย", "สถานะความเสียหาย", "ระดับก่อนซ่อม", "วันที่ซ่อม", "วิธีซ่อม/ผู้ดำเนินการ", "ตำแหน่ง/องค์อาคาร", "พื้นที่ (ตร.ม.)", "ยาวจากโมเดล (ม.)", "กว้างจากโมเดล (ม.)",
    "ยาววัดเพิ่ม (ม.)", "กว้างวัดเพิ่ม (ม.)", "ลึก (มม.)", "ความกว้างรอยร้าว (มม.)", "รายละเอียด", "หมายเหตุ", "วันที่ตรวจ", "ผู้ตรวจ", "E", "N", "Z", "รูปก่อนซ่อม", "รูปหลังซ่อม", "แก้ไขล่าสุดโดย", "ลิงก์"];
  const base = shareUrl();
  const rows = [...data.tags].sort(byId).map((t) => [t.id, t.kind === "area" ? "พื้นที่" : "จุด", t.type, sev(t.severity).label,
    t.severityBefore != null ? sev(t.severityBefore).label : "", t.repairDate || "", t.repairMethod || "", t.element, t.area ?? "", t.length ?? "", t.width ?? "",
    t.dimL, t.dimW, t.dimD, t.crackWidth, t.description, t.note, t.date, t.inspector, ...t.position, t.photoCount || 0, t.photoAfterCount || 0, t.updatedBy || "", base + "?tag=" + t.id]);
  const csv = [head, ...rows].map((r) => r.map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(",")).join("\r\n");
  download("damage-summary.csv", "﻿" + csv, "text/csv");
}
$id("importFile").onchange = async (e) => {
  const f = e.target.files[0]; if (!f) return;
  let incoming;
  try { incoming = normalize(JSON.parse(await f.text())).tags; } catch (_) { toast("ไฟล์ไม่ถูกต้อง"); e.target.value = ""; return; }
  let n = 0;
  toast(`กำลังนำเข้า ${incoming.length} รายการ…`, 10000);
  if (store.saveTags && incoming.every((t) => !(Array.isArray(t.photos) && t.photos.length))) {
    const list = incoming.map((t) => { const ex = data.tags.find((x) => x.id === t.id); return { ...t, _doc: ex?._doc || store.newId(), photos: undefined, photoCount: ex?.photoCount || 0 }; });
    const r = await bulkSave(list);
    toast(`นำเข้า ${r.done} จาก ${incoming.length} รายการแล้ว (รหัสที่ซ้ำจะเขียนทับรายการเดิม)`, 5000);
    e.target.value = ""; return;
  }
  for (const t of incoming) {
    const ex = data.tags.find((x) => x.id === t.id);
    const photos = Array.isArray(t.photos) ? t.photos : [];
    const tag = { ...t, _doc: ex?._doc || store.newId(), photos: undefined, photoCount: photos.length };
    try { await writeTag(tag, photos); n++; } catch (_) { break; }
  }
  toast(`นำเข้า ${n} จาก ${incoming.length} รายการแล้ว (รหัสที่ซ้ำจะเขียนทับรายการเดิม)`, 5000);
  e.target.value = "";
};

// ---------- ผู้แก้ไข (เฉพาะเจ้าของ) ----------
function showEditors() {
  let list = [...auth.editors];
  openPanel("จัดการผู้แก้ไข", "");
  panelMode = "editors";
  const draw_ = () => {
    $id("panelBody").innerHTML = `<p class="muted">คนที่ได้ link ดูได้ทุกคน แต่จะเพิ่ม แก้ หรือลบรายการได้เฉพาะบัญชี Google ในรายชื่อนี้ (เจ้าของ ${esc(C.ownerEmail)} แก้ได้เสมอ)</p>
      <div class="form">
        ${list.length ? list.map((e, i) => `<div class="editor-row"><span>${esc(e)}</span><button class="btn" data-i="${i}">ลบ</button></div>`).join("") : `<p class="muted">ยังไม่มีผู้แก้ไขเพิ่มเติม</p>`}
        <label>เพิ่มอีเมล (บัญชี Google)</label>
        <div class="row-add"><input id="edNew" type="email" placeholder="name@gmail.com"><button class="btn" id="edAdd">เพิ่ม</button></div>
        <div class="auto" id="edMsg"></div>
        <div class="actions"><button class="btn primary" id="edSave">บันทึกรายชื่อ</button></div>
      </div>`;
    $id("panelBody").querySelectorAll(".editor-row button").forEach((b) => b.onclick = () => { list.splice(+b.dataset.i, 1); draw_(); });
    $id("edAdd").onclick = () => {
      const v = $id("edNew").value.trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) { $id("edMsg").textContent = "รูปแบบอีเมลไม่ถูกต้อง"; return; }
      if (!list.includes(v)) list.push(v);
      draw_();
    };
    $id("edSave").onclick = async () => {
      try { await store.setEditors(list); toast("บันทึกรายชื่อผู้แก้ไขแล้ว"); closePanel(); }
      catch (e) { $id("edMsg").textContent = "บันทึกไม่สำเร็จ: " + (e?.code || e?.message || e); }
    };
  };
  draw_();
}
const ROLE_TEXT = { owner: "เจ้าของโครงการ", team: "ทีม Performax", cpac: "ทีม CPAC" };
function showKeyLogin() {
  openPanel("เข้าสู่โหมดแก้ไข", `<form class="form" id="keyForm" autocomplete="off">
    <label>รหัสสำหรับแก้ไข</label>
    <input type="password" name="k" required autocomplete="current-password" placeholder="ใส่รหัสที่ได้รับ">
    <div class="auto" id="keyMsg">รหัสจะจำไว้ในเครื่องนี้ ครั้งต่อไปเปิดแล้วแก้ไขได้ทันที (กดชื่อมุมขวาบนเพื่อออก)</div>
    <div class="actions"><button class="btn primary" type="submit">เข้าสู่โหมดแก้ไข</button><button class="btn" type="button" id="kCancel">ยกเลิก</button></div>
  </form>`);
  panelMode = "login";
  const f = $id("keyForm"); f.k.focus();
  $id("kCancel").onclick = closePanel;
  f.onsubmit = async (e) => {
    e.preventDefault();
    const k = f.k.value.trim(); const msg = $id("keyMsg");
    msg.textContent = "กำลังตรวจรหัส…"; msg.style.color = "";
    try {
      const r = await store.checkKey(k);
      if (!r) { msg.textContent = "รหัสไม่ถูกต้อง"; msg.style.color = "#f85149"; return; }
      try { localStorage.setItem(KEY_STORE, k); } catch (_) {}
      msg.textContent = `ยืนยันแล้ว — ${ROLE_TEXT[r.role] || r.role} กำลังเปิดโหมดแก้ไข…`;
      history.replaceState(null, "", location.pathname + location.search); location.reload();
    } catch (err) { msg.textContent = "ตรวจรหัสไม่ได้ — ตรวจการเชื่อมต่ออินเทอร์เน็ต"; msg.style.color = "#f85149"; }
  };
}
$id("btnLogin").onclick = async (e) => {
  e.stopPropagation();
  if (store && store.kind === "gas") {
    if (!EDIT) { showKeyLogin(); return; }
    const m = $id("userMenu");
    $id("userEmail").textContent = `แก้ไขในนาม ${auth.name || "-"} · ${ROLE_TEXT[auth.role] || ""}`;
    $id("btnLogout").textContent = "ออกจากโหมดแก้ไข";
    m.hidden = !m.hidden; return;
  }
  if (!auth.user || auth.user.isAnonymous) {
    try { await store.signIn(); } catch (err) { if (err?.code !== "auth/popup-closed-by-user") toast("เข้าสู่ระบบไม่สำเร็จ: " + (err?.code || err?.message || err), 6000); }
    return;
  }
  const m = $id("userMenu");
  $id("userEmail").textContent = auth.email + (EDIT ? (auth.isOwner ? " · เจ้าของ" : " · ผู้แก้ไข") : " · ไม่มีสิทธิ์แก้ไข");
  m.hidden = !m.hidden;
};
$id("btnLogout").onclick = () => {
  if (store && store.kind === "gas") { try { localStorage.removeItem(KEY_STORE); } catch (_) {} history.replaceState(null, "", location.pathname + location.search); location.reload(); return; }
  $id("userMenu").hidden = true; store.signOut(); cancelDraw(); if (panelMode === "form" || panelMode === "editors") closePanel(); };
document.addEventListener("click", (e) => { if (!$id("userMenu").contains(e.target)) $id("userMenu").hidden = true; });
addEventListener("online", () => setSync("busy", "กำลังซิงก์…"));
addEventListener("offline", () => setSync("off", "ออฟไลน์ — จะบันทึกขึ้นออนไลน์เมื่อมีสัญญาณ"));

// ---------- กริดอ้างอิง (เทียบกริดของรายงานกับพิกัดโมเดล) ----------
let gridMeta = { points: [] };   // {points:[{L,N,x,y,z}]}
let gridModel = null;
let gridShown = false;
let gridGroup = null;
const gridLabelEls = [];
function setGridMeta(m) {
  gridMeta = m && Array.isArray(m.points) ? m : { points: [] };
  if (gridMeta.axes) { gridModel = G.axesModel(gridMeta.axes, gridMeta.zTable || null); }
  else {
    const f = gridMeta.points.length >= 3 ? G.fitGrid(gridMeta.points, { zTable: gridMeta.zTable || null }) : null;
    gridModel = f && !f.error ? f : null;
  }
  if (gridShown) drawGrid();
  if (panelMode === "grid") showGridPanel();
}
function clearGrid() {
  if (gridGroup) { overlayGroup.remove(gridGroup); gridGroup.traverse((o) => { o.geometry?.dispose(); o.material?.dispose(); }); gridGroup = null; }
  gridLabelEls.splice(0).forEach((e) => e.el.remove());
}
// เส้นกริด: Zone 1 (A–N) มีแนว 1–3, ส่วน N–AP มีแนว 1–15
function drawGrid() {
  clearGrid();
  if (!gridModel || !overlayGroup) return;
  gridGroup = new THREE.Group();
  const mat = occludable(new THREE.LineBasicMaterial({ color: 0x58a6ff, transparent: true, opacity: 0.9 }));
  // เส้นกริดพาดตามผิวท่า: ผ่านทุกจุดตัด โดยใช้ระดับผิวที่วัดจาก point cloud
  const poly = (ws) => {
    const g = new THREE.BufferGeometry().setFromPoints(ws.map((w) => toLocal([w[0], w[1], w[2] + 0.05])));
    const l = new THREE.Line(g, mat); l.renderOrder = 8; gridGroup.add(l);
  };
  const iN = G.LETTERS.indexOf("N");
  G.LETTERS.forEach((L, i) => {
    const nMax = i < iN ? 3 : 15;
    poly(G.NUMBERS.slice(0, nMax).map((N) => G.gridWorld(gridModel, L, N)));
    addGridLabel(L, G.gridWorld(gridModel, L, "1"), -1.5, 0);
  });
  G.NUMBERS.forEach((N) => {
    const k = Number(N);
    poly(G.LETTERS.slice(k <= 3 ? 0 : iN).map((L) => G.gridWorld(gridModel, L, N)));
    addGridLabel(N, G.gridWorld(gridModel, "AP", N), 0, 1.5);
  });
  overlayGroup.add(gridGroup);
}
function addGridLabel(text, w, dv, du) {
  // เลื่อนป้ายออกจากปลายเส้นเล็กน้อยตามทิศของกริด
  const u = G.letterDist(G.LETTERS[0]);
  const p = [w[0] + du * gridModel.cx[1] / gridModel.scaleU + dv * gridModel.cx[2] / gridModel.scaleV,
             w[1] + du * gridModel.cy[1] / gridModel.scaleU + dv * gridModel.cy[2] / gridModel.scaleV, w[2]];
  const el = document.createElement("div"); el.className = "grid-label"; el.textContent = text;
  $id("labels").appendChild(el); gridLabelEls.push({ el, p });
}
function showGridPanel() {
  const pts = gridMeta.points;
  const fit = pts.length >= 3 ? G.fitGrid(pts, { zTable: gridMeta.zTable || null }) : null;
  const res = fit && !fit.error ? new Map(fit.residuals.map((r) => [r.label, r])) : new Map();
  const quality = gridMeta.axes ? `<div class="fit">กริดปรับตามแนวคานที่วัดจาก point cloud (${esc(gridMeta.axes.note || "")})</div><p class="muted">ถ้าเพิ่มหรือลบจุดอ้างอิง ระบบจะกลับไปใช้การคำนวณจากจุดอ้างอิงแทน</p>`
    : !fit ? `<p class="muted">ต้องมีจุดอ้างอิงอย่างน้อย 3 จุด กระจายทั้งแนวตัวอักษรและแนวตัวเลข แนะนำ A/1, AP/1, AP/15 และเพิ่มจุดที่ 4–5 ไว้ตรวจ</p>`
    : fit.error ? `<p class="warn">${esc(fit.error)}</p>`
    : `<div class="fit ${fit.rms > 0.5 ? "bad" : ""}">กริดตั้งฉาก · ความคลาดเคลื่อนเฉลี่ย ${fmt(fit.rms)} ม. · ระยะจริงเทียบแบบ: แนวตัวอักษร ${fmt(fit.scaleU * 100, 1)}% · แนวตัวเลข ${fmt(fit.scaleV * 100, 1)}%${gridMeta.zTable ? ` · ระดับผิวท่าวัดจากโมเดล ${Object.keys(gridMeta.zTable).length} จุดตัด` : ""}</div>
       <p class="muted">${pts.length === 3 ? "3 จุดพอดีเป๊ะเสมอ ให้เพิ่มจุดที่ 4 เพื่อตรวจความถูกต้อง" : fit.rms > 0.5 ? "คลาดเกิน 0.5 ม. — ตรวจว่าใส่ชื่อกริดถูกหรือแตะตรงจุดตัดจริง" : "ใช้ได้ — กด 'แสดงเส้นกริด' แล้วดูว่าเส้นทับรอยต่อแผ่นพื้นและแนวคานหรือไม่"}</p>`;
  openPanel("กริดอ้างอิง", `
    <p class="muted">แตะจุดตัดกริดบนโมเดลที่รู้แน่ว่าเป็นกริดไหน แล้วใส่ชื่อกริด ระบบจะคำนวณกริดทั้งผืนให้ (ระยะตามแบบ: A–N 4.00 ม., N–AP 3.50 ม., แนวตัวเลข 3.50 ม.)</p>
    <div class="grid-pts">${pts.map((p, i) => { const r = res.get(p.L + "/" + p.N);
      return `<div class="editor-row"><span><b>${esc(p.L)}/${esc(p.N)}</b> <span class="muted">${r ? "คลาด " + fmt(r.dxy) + " ม." : ""}</span></span><button class="btn" data-i="${i}">ลบ</button></div>`; }).join("") || `<p class="muted">ยังไม่มีจุดอ้างอิง</p>`}</div>
    ${quality}
    <div class="actions">
      <button class="btn primary" id="gAdd">＋ เพิ่มจุดอ้างอิง</button>
      <button class="btn" id="gShow" ${gridModel ? "" : "disabled"}>${gridShown ? "ซ่อนเส้นกริด" : "แสดงเส้นกริด"}</button>
    </div>`);
  panelMode = "grid";
  $id("panelBody").querySelectorAll(".grid-pts button").forEach((b) => b.onclick = async () => {
    const pts2 = gridMeta.points.filter((_, i) => i !== +b.dataset.i);
    await saveGrid(pts2);
  });
  $id("gShow").onclick = () => { gridShown = !gridShown; if (gridShown) drawGrid(); else clearGrid(); showGridPanel(); };
  $id("gAdd").onclick = () => {
    startDraw("gridpt");
    draw.onPick = (xyz) => askGridLabel(xyz);
  };
}
function askGridLabel(xyz) {
  openPanel("ชื่อกริดของจุดนี้", `<form class="form" id="gForm">
      <label>จุดตัดกริด (แนวตัวอักษร / แนวตัวเลข)</label>
      <input name="g" placeholder="เช่น A/1 หรือ AP/15" autofocus>
      <div class="auto" id="gMsg">E ${fmt(xyz[0], 2)} · N ${fmt(xyz[1], 2)} · Z ${fmt(xyz[2], 2)}</div>
      <div class="actions"><button class="btn primary" type="submit">บันทึกจุด</button><button class="btn" type="button" id="gCancel">ยกเลิก</button></div></form>`);
  panelMode = "gridask";
  $id("gCancel").onclick = showGridPanel;
  $id("gForm").onsubmit = async (e) => {
    e.preventDefault();
    const g = G.parseGridPoint(e.target.g.value);
    if (!g) { $id("gMsg").textContent = "รูปแบบไม่ถูกต้อง — ใช้ เช่น A/1, N/3, AP/15 (ตัวอักษร A–AP, ตัวเลข 1–15)"; return; }
    const pts = gridMeta.points.filter((p) => !(p.L === g.L && p.N === g.N));
    pts.push({ ...g, x: r3(xyz[0]), y: r3(xyz[1]), z: r3(xyz[2]) });
    await saveGrid(pts);
  };
}
async function saveGrid(points) {
  const next = { points, zTable: gridMeta.zTable || null, previousAxes: gridMeta.axes || gridMeta.previousAxes || null };
  try { await store.setMeta("grid", next); setGridMeta(next); showGridPanel(); }
  catch (e) { toast("บันทึกจุดอ้างอิงไม่สำเร็จ: " + (e?.code || e?.message || e), 6000); }
}

// ---------- นำเข้ารายการจากรายงาน ----------
const REPORT_SOURCE = "report-cpac-20261106";
const POS_TEXT = {
  arrow: "ตามปลายลูกศรในภาพร่างของรายงาน (ค่าประมาณ ±0.5–1 ม.)",
  "arrow-check": "ตามปลายลูกศรในภาพร่างของรายงาน แต่ยังไม่ชัวร์",
  cell: "ยังไม่ได้ย้าย — วางไว้ในช่องกริดตามรายงาน (ไม่ใช่ตำแหน่งจริงของแผล)",
  manual: "ย้ายด้วยมือในโมเดลแล้ว",
  confirmed: "ตรวจและยืนยันตำแหน่งแล้ว",
};
const UNDER_DEPTH = 0.6;   // วางหมุดใต้ท่าต่ำกว่าผิวพื้นโดยประมาณ (ม.)
const SEV_MAP = { "เล็กน้อย": 1, "ปานกลาง": 2, "เร่งด่วน": 3 };
let reportItems = null;
async function loadReportItems() {
  if (!reportItems) reportItems = (await (await fetch("report-tags.json", { cache: "no-cache" })).json()).items;
  return reportItems;
}
function buildReportTag(it, model) {
  const isUnder = it.surface === "under";
  const loc = G.locate(model, it.gridLetter, it.gridNum);
  if (!loc) return null;
  const down = isUnder ? UNDER_DEPTH : 0;
  const t = {
    id: it.id, source: REPORT_SOURCE, surface: it.surface, zone: it.zone, gridText: it.gridText, locText: it.locText,
    type: it.damage, severity: it.status === "ซ่อมแล้ว" ? REPAIRED : (SEV_MAP[it.severity] ?? 0), ...(it.status === "ซ่อมแล้ว" ? { severityBefore: SEV_MAP[it.severity] ?? 0, repairMethod: "รายงาน CPAC ระบุว่าซ่อมแล้ว" } : {}), element: `${isUnder ? "ใต้ท่า" : "ผิวบนท่า"} Zone ${it.zone} · ${it.element}`,
    description: `ตามรายงาน: ${it.element}${it.damage ? " — " + it.damage : ""}`, note: it.reviewNote || "",
    reportArea: it.area, reportPage: it.page, repairStatus: it.status, approx: isUnder || !!loc.isRect,
    inspector: "CPAC (รายงาน 6 พ.ย. 2569)", date: "2026-11-06",
  };
  let center = loc.center.slice(); center[2] -= down;
  if (it.shape.startsWith("พื้นที่") && loc.isRect) {
    // กรอบตามช่วงกริด (ใต้ท่า: หดเข้า 0.3 ม. เพื่อไม่ทับคาน)
    const inset = isUnder ? 0.3 : 0;
    const uu = [loc.u0 + inset, loc.u1 - inset], vv = [loc.v0 + inset, loc.v1 - inset];
    const pts = [[uu[0], vv[0]], [uu[1], vv[0]], [uu[1], vv[1]], [uu[0], vv[1]]].map(([u, v]) => { const w = G.toWorld(model, u, v); w[2] -= down; return w.map(r3); });
    const m = polygonMetrics(pts.map((p) => new THREE.Vector3(...p)));
    Object.assign(t, { kind: "area", points: pts, area: r3(m.area), perimeter: r3(m.perimeter), length: r3(m.length), width: r3(m.width), tilt: Math.round(m.tilt), rangeBox: !isUnder });
  } else {
    t.kind = "pin";
  }
  t.position = center.map(r3);
  t.camera = { position: [center[0], center[1] - 14, center[2] + (isUnder ? -6 : 16)].map(r3) };
  return t;
}
// ใต้ท่า: หลายรายการในช่องเดียวกัน → เรียงหมุดเป็นตารางในช่อง (ไม่ใช่ตำแหน่งจริง)
function spreadInCells(tags, model) {
  const groups = new Map();
  for (const t of tags) if (t.surface === "under" && t.kind === "pin") {
    const k = t.gridText; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(t);
  }
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const n = list.length, cols = Math.ceil(Math.sqrt(n)), rows = Math.ceil(n / cols);
    const step = 0.9; // ม.
    const eu = [model.cx[1] / model.scaleU, model.cy[1] / model.scaleU], ev = [model.cx[2] / model.scaleV, model.cy[2] / model.scaleV];
    list.forEach((t, i) => {
      const du = ((i % cols) - (cols - 1) / 2) * step, dv = (Math.floor(i / cols) - (rows - 1) / 2) * step;
      t.position = [r3(t.position[0] + du * eu[0] + dv * ev[0]), r3(t.position[1] + du * eu[1] + dv * ev[1]), t.position[2]];
    });
  }
}
async function showReportImport() {
  const items = await loadReportItems();
  const has = new Set(data.tags.map((t) => t.id));
  const cnt = (f) => items.filter(f).length;
  const nTop = cnt((i) => i.surface === "top"), nUnder = cnt((i) => i.surface === "under");
  const nRepaired = cnt((i) => i.status === "ซ่อมแล้ว"), nAmb = cnt((i) => i.ambiguous), nExist = cnt((i) => has.has(i.id));
  openPanel("นำเข้ารายการจากรายงาน", `
    ${gridModel ? "" : `<p class="warn">ยังไม่ได้ตั้งกริดอ้างอิง — ต้องตั้งก่อน (เมนู ไฟล์ → ตั้งกริดอ้างอิง)</p>`}
    <div class="form">
      <label><input type="checkbox" id="riTop" checked> ผิวบนท่า ${nTop} รายการ (T-1 ถึง T-27)</label>
      <label><input type="checkbox" id="riUnder"> ใต้ท่า ${nUnder} รายการ (U-…) — ตำแหน่งโดยประมาณระดับช่องกริด</label>
      <label><input type="checkbox" id="riRep"> รวมรายการที่รายงานระบุว่า "ซ่อมแล้ว" (${nRepaired})</label>
    </div>
    <p class="muted">ข้ามรายการที่ตำแหน่งกำกวม ${nAmb} รายการ (U-N19 ถึง U-N25) และรายการที่มีรหัสนี้ในโมเดลแล้ว ${nExist} รายการ ทุกรายการที่นำเข้าจะติดป้ายแหล่งที่มา ลบออกทีเดียวได้จากเมนู "ลบรายการที่นำเข้าจากรายงาน"</p>
    <div class="actions"><button class="btn primary" id="riGo" ${gridModel ? "" : "disabled"}>นำเข้า</button></div>
    <div class="auto" id="riMsg"></div>`);
  panelMode = "report";
  $id("riGo").onclick = async () => {
    const want = items.filter((i) => ((i.surface === "top" && $id("riTop").checked) || (i.surface === "under" && $id("riUnder").checked))
      && (i.status !== "ซ่อมแล้ว" || $id("riRep").checked) && !i.ambiguous && !has.has(i.id));
    const tags = want.map((i) => buildReportTag(i, gridModel)).filter(Boolean);
    spreadInCells(tags, gridModel);
    if (!tags.length) { $id("riMsg").textContent = "ไม่มีรายการให้นำเข้า"; return; }
    $id("riGo").disabled = true;
    const now = new Date().toISOString();
    const queue = tags.map((t) => ({ ...t, _doc: store.newId(), createdAt: now, updatedAt: now, photoCount: 0 }));
    const { done, fail } = await bulkSave(queue, (d, f) => { $id("riMsg") && ($id("riMsg").textContent = `บันทึกแล้ว ${d} / ${tags.length}${f ? ` · ไม่สำเร็จ ${f}` : ""}`); });
    toast(`นำเข้า ${done} รายการ${fail ? ` (ไม่สำเร็จ ${fail})` : ""}`, 5000);
    $id("fSurf").value = ""; setListOpen(true);
  };
}

// ---------- ลบข้อมูล (แผนสำรอง) ----------
function showDeletePanel(scope) {
  const targets = scope === "report" ? data.tags.filter((t) => t.source === REPORT_SOURCE) : [...data.tags];
  const word = "ลบ";
  openPanel(scope === "report" ? "ลบรายการที่นำเข้าจากรายงาน" : "ลบรายการทั้งหมด", `
    <p>จะลบ <b>${targets.length}</b> รายการ${scope === "report" ? " ที่นำเข้าจากรายงาน (รายการที่ปักเองไม่ถูกลบ)" : " ทั้งหมดในโมเดล รวมรูปถ่าย"}</p>
    <p class="warn">ลบแล้วกู้คืนในแอปไม่ได้ ระบบจะดาวน์โหลดไฟล์สำรอง (JSON) ให้ก่อนลบ ซึ่งนำกลับมาได้ด้วยเมนู "นำเข้าจากไฟล์ JSON"</p>
    <div class="form"><label>พิมพ์คำว่า “${word}” เพื่อยืนยัน</label><input id="delWord" autocomplete="off"></div>
    <div class="actions"><button class="btn danger" id="delGo" disabled>ดาวน์โหลดไฟล์สำรองแล้วลบ ${targets.length} รายการ</button></div>
    <div class="auto" id="delMsg"></div>`);
  panelMode = "delete";
  $id("delWord").oninput = (e) => { $id("delGo").disabled = e.target.value.trim() !== word || !targets.length; };
  $id("delGo").onclick = async () => {
    $id("delGo").disabled = true;
    await exportJson(targets);
    const { done, fail } = await bulkDelete(targets.map((t) => t._doc), (d, f) => { $id("delMsg") && ($id("delMsg").textContent = `ลบแล้ว ${d} / ${targets.length}${f ? ` · ไม่สำเร็จ ${f}` : ""}`); });
    toast(`ลบ ${done} รายการแล้ว${fail ? ` (ไม่สำเร็จ ${fail})` : ""}`, 5000);
  };
}

// ---------- จุด save (เก็บได้หลายจุด) ----------
// meta/savepoint = จุดที่ 1 (กริดเสร็จ), meta/savepoint2, savepoint3 … = จุดถัดไป
// แต่ละจุดเก็บ: กริด + สำเนารายการ (ไม่รวมรูป) ณ เวลานั้น
const SP_KEYS = ["savepoint", "savepoint2", "savepoint3", "savepoint4", "savepoint5", "savepoint6", "savepoint7", "savepoint8", "savepoint9", "savepoint10"];
const savepoints = {};
let spState = "idle"; // idle | loading | ready
const spSeen = new Set();
function loadSavepoints() {
  if (spState !== "idle" || !store?.subscribeMeta) return;
  spState = "loading";
  SP_KEYS.forEach((k) => store.subscribeMeta(k, (m) => {
    if (m && !m.deleted) savepoints[k] = m; else delete savepoints[k];
    spSeen.add(k); if (spSeen.size >= SP_KEYS.length) spState = "ready";
    if (panelMode === "savepoint" && (spState === "ready")) showSavepointPanel();
  }));
}
let autoBackups = null;
function tagSnapshot() {
  return data.tags.map((t) => { const c = { ...t }; delete c._pending; delete c.serverUpdatedAt; delete c.photos; return c; });
}
function snapTags(sp) { if (sp.tagsJson) { try { return JSON.parse(sp.tagsJson); } catch (_) { return []; } } return sp.tags || []; }
function showSavepointPanel() {
  if (spState !== "ready") {
    loadSavepoints();
    openPanel("จุด save", `<p class="muted">กำลังโหลดรายการจุด save…</p>`); panelMode = "savepoint"; return;
  }
  const list = SP_KEYS.filter((k) => savepoints[k]).map((k) => [k, savepoints[k]]);
  const nextKey = SP_KEYS.find((k) => !savepoints[k]);
  openPanel("จุด save", `
    ${list.length ? list.map(([k, sp], i) => {
      const after = data.tags.filter((t) => String(t.createdAt || "") > sp.createdAt).length;
      const spTags = snapTags(sp);
      const missing = spTags.filter((t) => !data.tags.some((x) => x._doc === t._doc)).length;
      return `<div class="fit"><b>จุดที่ ${i + 1}: ${esc(sp.label || k)}</b><br>
        <span class="muted">บันทึกเมื่อ ${esc(new Date(sp.createdAt).toLocaleString("th-TH"))} · มีรายการ ${sp.tagCount} รายการ</span><br>
        <span class="muted">ถ้าย้อนกลับ: คืนค่ากริด · ลบรายการที่เพิ่มหลังจากนั้น ${after} รายการ${spTags.length ? ` · สร้างรายการที่หายไปคืน ${missing} รายการ` : ""}</span>
        <div class="actions"><button class="btn danger" data-sp="${k}">ย้อนกลับไปจุดนี้</button></div></div>`; }).join("") : `<p class="muted">ยังไม่มีจุด save</p>`}
    <div class="form" id="spConfirm" hidden><label id="spLabel"></label><input id="spWord" autocomplete="off" placeholder="พิมพ์ ย้อนกลับ"><div class="actions"><button class="btn danger" id="spGo" disabled>ยืนยันย้อนกลับ</button></div><div class="auto" id="spMsg"></div></div>
    <hr style="border-color:var(--line)">
    ${nextKey ? `<div class="form"><label>ชื่อจุด save ใหม่</label><input id="spName" value="ขั้นที่ ${list.length + 1}"></div>
      <div class="actions"><button class="btn primary" id="spNew">บันทึกจุด save ใหม่จากสถานะตอนนี้</button></div>` : `<p class="muted">ครบ ${SP_KEYS.length} จุดแล้ว</p>`}
    ${store?.listBackups ? `<hr style="border-color:var(--line)"><b>สำรองอัตโนมัติ (ก่อนทีม CPAC แก้ไข)</b>
      <div id="abList">${autoBackups ? (autoBackups.length ? autoBackups.map((b) => `<div class="fit">${esc(b.name)}<br><span class="muted">${esc(new Date(b.created).toLocaleString("th-TH"))}</span>
        <div class="actions"><button class="btn danger" data-ab="${esc(b.id)}">ย้อนกลับไปชุดนี้</button></div></div>`).join("") : `<p class="muted">ยังไม่มีการสำรองอัตโนมัติ</p>`)
        : `<div class="actions"><button class="btn" id="abLoad">แสดงรายการสำรองอัตโนมัติ</button></div>`}</div>` : ""}`);
  panelMode = "savepoint";
  $id("abLoad") && ($id("abLoad").onclick = async () => {
    $id("abLoad").disabled = true; $id("abLoad").textContent = "กำลังโหลด…";
    try { autoBackups = await store.listBackups(); } catch (e) { toast("โหลดรายการสำรองไม่ได้: " + (e?.detail || e?.message || e), 5000); }
    showSavepointPanel();
  });
  $id("panelBody").querySelectorAll("[data-ab]").forEach((b) => b.onclick = () => {
    const bk = autoBackups.find((x) => x.id === b.dataset.ab);
    $id("spConfirm").hidden = false; $id("spLabel").textContent = `ย้อนกลับไป "${bk.name}" — รายการทั้งหมดจะกลับไปเป็นตามชุดสำรองนี้ (ระบบสำรองสถานะปัจจุบันไว้ก่อนให้อัตโนมัติ) พิมพ์คำว่า “ย้อนกลับ” เพื่อยืนยัน`;
    $id("spWord").value = ""; $id("spGo").disabled = true;
    $id("spWord").oninput = (e) => { $id("spGo").disabled = e.target.value.trim() !== "ย้อนกลับ"; };
    $id("spGo").onclick = async () => {
      $id("spGo").disabled = true; $id("spMsg").textContent = "กำลังย้อนกลับ…";
      try { const r = await store.restoreBackup(bk.id); autoBackups = null; toast(`ย้อนกลับแล้ว (${r.restored} รายการ)`, 5000); showSavepointPanel(); }
      catch (e) { $id("spMsg").textContent = "ย้อนกลับไม่สำเร็จ: " + (e?.detail || e?.message || e); }
    };
  });
  $id("spNew") && ($id("spNew").onclick = async () => {
    const sp2 = { label: $id("spName").value.trim() || nextKey, createdAt: new Date().toISOString(), grid: JSON.parse(JSON.stringify(gridMeta)), tagCount: data.tags.length, tagsJson: JSON.stringify(tagSnapshot()) };
    try { await store.setMeta(nextKey, sp2); savepoints[nextKey] = sp2; toast("บันทึกจุด save แล้ว"); showSavepointPanel(); }
    catch (e) { toast("บันทึกไม่สำเร็จ: " + (e?.code || e?.message || e), 6000); }
  });
  $id("panelBody").querySelectorAll("[data-sp]").forEach((b) => b.onclick = () => {
    const k = b.dataset.sp, sp = savepoints[k];
    $id("spConfirm").hidden = false; $id("spLabel").textContent = `ย้อนกลับไป "${sp.label}" — พิมพ์คำว่า “ย้อนกลับ” เพื่อยืนยัน`;
    $id("spWord").value = ""; $id("spGo").disabled = true;
    $id("spWord").oninput = (e) => { $id("spGo").disabled = e.target.value.trim() !== "ย้อนกลับ"; };
    $id("spGo").onclick = () => restoreSavepoint(sp);
  });
}
async function restoreSavepoint(sp) {
  $id("spGo").disabled = true;
  const msg = (t) => { if ($id("spMsg")) $id("spMsg").textContent = t; };
  try {
    const after = data.tags.filter((t) => String(t.createdAt || "") > sp.createdAt);
    if (after.length) {
      await exportJson(after);
      await bulkDelete(after.map((t) => t._doc), (d) => msg(`ลบแล้ว ${d} / ${after.length}`));
    }
    const spTags = snapTags(sp);
    if (spTags.length) {
      // คืนรายการตามสำเนา (ตำแหน่ง/ข้อมูล) — รูปถ่ายเดิมยังอยู่ถ้ารายการไม่ถูกลบ
      const need = spTags.filter((t) => { const cur = data.tags.find((x) => x._doc === t._doc); return !cur || cur.updatedAt !== t.updatedAt; })
        .map((t) => { const cur = data.tags.find((x) => x._doc === t._doc); return { ...t, photoCount: cur?.photoCount ?? t.photoCount ?? 0 }; });
      await bulkSave(need, (d) => msg(`คืนรายการ ${d} / ${need.length}`));
    }
    const g = { ...sp.grid, restoredFrom: sp.createdAt };
    await store.setMeta("grid", g); setGridMeta(g);
    toast(`ย้อนกลับไป "${sp.label}" แล้ว`, 5000); closePanel();
  } catch (e) { msg("ย้อนกลับไม่สำเร็จ: " + (e?.code || e?.message || e)); }
}

// ---------- UI wiring ----------
function hideMenus() { $id("moreMenu").hidden = true; $id("legend").hidden = true; }
$id("btnList").onclick = () => { hideMenus(); setListOpen(!listOpen); };
$id("btnLegend").onclick = () => { const l = $id("legend"); l.hidden = !l.hidden; };
$id("legendItems").innerHTML = SEVERITY.map((s) => `<div class="sev-row"><span class="dot" style="background:${s.color}"></span>${s.label}</div>`).join("");
$id("prefAuto").checked = pref(PREF.autoPhotos);
$id("prefSaver").checked = pref(PREF.saver);
$id("prefAuto").onchange = (e) => setPref(PREF.autoPhotos, e.target.checked);
$id("prefSaver").onchange = (e) => { setPref(PREF.saver, e.target.checked); applyBudget(); toast(e.target.checked ? "เปิดโหมดประหยัดเน็ต — โมเดลจะโหลดจุดน้อยลง" : "ปิดโหมดประหยัดเน็ตแล้ว", 3000); };
$id("btnClosePanel").onclick = closePanel;
$id("btnAddPin").onclick = () => startDraw("pin");
$id("btnAddArea").onclick = () => startDraw("area");
$id("btnUndoPt").onclick = undoPoint;
$id("btnFinish").onclick = () => draw && finishDraw();
$id("btnCancelDraw").onclick = cancelDraw;
$id("btnMore").onclick = (e) => { e.stopPropagation(); $id("moreMenu").hidden = !$id("moreMenu").hidden; };
$id("moreMenu").onclick = (e) => {
  const act = e.target.dataset.act; if (!act) return; $id("moreMenu").hidden = true;
  if (act === "export") exportJson();
  if (act === "import") $id("importFile").click();
  if (act === "csv") exportCsv();
  if (act === "editors") showEditors();
  if (act === "grid") showGridPanel();
  if (act === "savepoint") showSavepointPanel();
  if (act === "report") showReportImport();
  if (act === "del-report") showDeletePanel("report");
  if (act === "del-all") showDeletePanel("all");
  if (act === "share-view") copyText(shareUrl().toString(), "คัดลอกลิงก์ดูอย่างเดียวแล้ว");
  if (act === "share-edit") { const u = shareUrl(); u.hash = "edit=" + C.editKey; copyText(u.toString(), "คัดลอกลิงก์แก้ไขแล้ว — ส่งให้เฉพาะคนที่ให้แก้ไขได้"); }
};
document.addEventListener("click", (e) => { if (!$id("moreMenu").contains(e.target) && e.target.id !== "btnMore") $id("moreMenu").hidden = true; });
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { if (draw) cancelDraw(); else closePanel(); }
  if (e.key === "Enter" && draw?.kind === "area" && document.activeElement === document.body) finishDraw();
});
