/* WorkDash app - the online version of opd_clinic.py.
   Patient data lives in your Google Sheet (through the OPD Schedule Web App); this page
   keeps only its settings (Web app URL, your defaults) in this browser. */
"use strict";

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = Forms.esc;
const LS_KEY = "workdash.settings.v1";

// ------------------------------------------------------------------ settings
function loadSettings() {
  try { return { ...WD.DEFAULTS, url: "", token: "", demo: false, ...JSON.parse(localStorage.getItem(LS_KEY) || "{}") }; }
  catch { return { ...WD.DEFAULTS, url: "", token: "", demo: false }; }
}
const S = loadSettings();
if (S.forms_v !== 2) { S.paper = "A4"; S.forms_v = 2; }       // once: A4 becomes the usual paper (Legal can still be picked)
WD.setClinicDay(S.clinic_day);
function saveSettings() { try { localStorage.setItem(LS_KEY, JSON.stringify(S)); } catch { /* private window */ } }
const connected = () => S.demo || S.url;

// ------------------------------------------------------------------ state
const state = {
  date: WD.today(), visits: [], patients: new Map(), schedule: null, sel: null, plan: null,
  justDecked: null, print: {}, loading: false, notes: [], notesOn: true, panel: null, loaded: false,
};
const todays = () => state.visits.filter(v => v.visit_date === WD.iso(state.date)).sort((a, b) => (+a.seq || 0) - (+b.seq || 0));
const selected = () => state.visits.find(v => v.id === state.sel) || null;
const fmtDay = d => WD.fmt(d, "med");

// ------------------------------------------------------------------ small UI helpers
function toast(msg, kind = "", ms = 5000) {
  const t = document.createElement("div");
  t.className = `toast ${kind}`;
  t.textContent = msg;
  $("#toasts").appendChild(t);
  setTimeout(() => t.remove(), ms);
}
function setStatus(text) { $("#status").textContent = text; }
const dlg = $("#dlg");
function openDialog(html, onReady) {
  dlg.innerHTML = `<div class="dlg">${html}</div>`;
  if (!dlg.open) dlg.showModal();
  dlg.scrollTop = 0;
  onReady && onReady(dlg);
}
const closeDialog = () => dlg.open && dlg.close();
async function copyText(text, okMsg) {
  try { await navigator.clipboard.writeText(text); toast(okMsg, "ok", 7000); }
  catch { toast("The browser didn't allow copying. Click on the page first, then try again.", "bad"); }
}

// ------------------------------------------------------------------ theme
// ◐ in the header cycles Auto (follow the computer) → Dark → Light. Remembered in this browser only.
const THEME_KEY = "workdash.theme";
function currentTheme() {
  try { const t = localStorage.getItem(THEME_KEY); return t === "dark" || t === "light" ? t : "auto"; } catch { return "auto"; }
}
function setTheme(t) {
  if (t === "auto") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.setAttribute("data-theme", t);
  try { if (t === "auto") localStorage.removeItem(THEME_KEY); else localStorage.setItem(THEME_KEY, t); } catch { /* private window */ }
  const b = $("#btn-theme");
  if (b) {
    b.textContent = { auto: "◐", dark: "☾", light: "☀" }[t];
    b.title = { auto: "Theme: follows this computer (click for dark)", dark: "Theme: dark (click for light)", light: "Theme: light (click to follow this computer)" }[t];
  }
}

// ------------------------------------------------------------------ backend
/* Two ways to reach the OPD Schedule Web App:
   1. fetch POST (normal), and
   2. a <script> tag GET (?p=<request>&callback=…), which some browsers still load when they
      drop the POST reply ("Failed to fetch") even though Google ran the request.
   After a POST reply is lost once, this page uses the script-tag route first for the rest of the visit. */
const SCRIPT_URL_MAX = 7500;          // longer requests (big imports) can only go by POST
let preferScriptTag = false;
let cbSeq = 0;

function viaScriptTag(body) {
  return new Promise((resolve, reject) => {
    const name = `__wd_cb_${Date.now()}_${cbSeq++}`;
    const el = document.createElement("script");
    const done = () => { clearTimeout(timer); delete window[name]; el.remove(); };
    const timer = setTimeout(() => { done(); reject(new Error("timeout")); }, 90000);
    window[name] = js => { done(); resolve(js); };
    el.onerror = () => { done(); reject(new Error("script load failed")); };
    el.src = `${S.url}?p=${encodeURIComponent(body)}&callback=${name}`;
    document.head.appendChild(el);
  });
}

async function viaFetch(body) {
  const r = await fetch(S.url, { method: "POST", body });
  try { return await r.json(); } catch { throw new Error("not json"); }
}

async function callGoogle(body) {
  const fits = S.url.length + 30 + encodeURIComponent(body).length < SCRIPT_URL_MAX;
  const order = preferScriptTag && fits ? [viaScriptTag, viaFetch] : fits ? [viaFetch, viaScriptTag] : [viaFetch, viaFetch];
  let last;
  for (let i = 0; i < order.length; i++) {
    try {
      const js = await order[i](body);
      if (order[i] === viaScriptTag && i > 0) preferScriptTag = true;
      return js;
    } catch (e) {
      last = e;
      console.warn(`WorkDash: ${order[i].name} failed (${e && e.message})`);
      if (i === 0) await new Promise(r => setTimeout(r, 800));
    }
  }
  throw new Error(last && last.message === "not json"
    ? "Unexpected reply from Google - check the Web app URL in Settings."
    : "Couldn't reach Google. Check the internet connection, or open Settings (⚙) → Test connection.");
}

async function api(action, payload = {}) {
  let js;
  if (S.demo) js = await Demo.call(action, payload);
  else {
    if (!S.url) throw new Error("Not connected - open Settings (⚙) and enter the Web app URL.");
    js = await callGoogle(JSON.stringify({ action, ...payload }));
    // A request repeated over the backup route may find its own earlier write already there
    if (action === "deck" && !js.ok && String(js.error || "").includes(`(${String(payload.name || "").trim()})`)) js = { ok: true };
  }
  if (!js.ok && js.error !== "date_mismatch") throw new Error(js.error === "bad token" ? "Your OPD Schedule Web App still asks for a key - paste the new script into Apps Script and deploy a new version." : (js.error || "Google said no"));
  return js;
}

const VISIT_FIELDS = ["id", "visit_date", "seq", "hospital_no", "name", "age_sex", "cc", "dx", "other", "nor",
  "ref_dept", "resident", "consultant", "dispo", "followup", "decked", "log_sig", "timer_start", "timer_secs"];
const PATIENT_FIELDS = ["hospital_no", "last", "first", "middle", "sex", "birthdate", "age", "religion", "address",
  "logged", "room", "adm_dx", "dx"];
const pick = (o, fields) => Object.fromEntries(fields.map(f => [f, o[f] === null || o[f] === undefined ? "" : String(o[f])]));

// ------------------------------------------------------------------ safety copy of unsaved typing
/* Everything typed is kept in this browser until Google confirms it was saved, then removed. So a reload,
   the Back button or a lost connection doesn't lose it: the next load puts it back and sends it.
   One entry per item, and tied to the connected sheet, so it can never be sent to another doctor's sheet.
     v:<visit id>    {new, f: {changed fields}, b: {what row bookkeeping was before}}
     p:<patient key> the patient's details          n:<note id> {hospital_no, name, f: {changed fields}}
     f:<visit id>    what was filled in under Print forms, kept FORMS_DAYS days    paste: the "Add a patient" box */
const KEEP = "workdash.keep.", FORMS_DAYS = 3;
const scope = () => { let h = 5381; for (const c of S.demo ? "demo" : S.url || "") h = (h * 33 + c.charCodeAt(0)) >>> 0; return `${KEEP}${h.toString(36)}.`; };
const keptMem = new Map();                                      // same data, for when the browser refuses storage
const keep = {
  set(k, val) { const key = scope() + k, t = JSON.stringify(val); keptMem.set(key, t); try { localStorage.setItem(key, t); } catch { /* full or private window */ } },
  get(k) { const key = scope() + k; let t = null; try { t = localStorage.getItem(key); } catch { /* ignore */ } t = t ?? keptMem.get(key); try { return t ? JSON.parse(t) : null; } catch { return null; } },
  del(k) { const key = scope() + k; keptMem.delete(key); try { localStorage.removeItem(key); } catch { /* ignore */ } },
  list(type) {                                                  // ids of one type
    const pre = scope() + type, all = new Set(keptMem.keys());
    try { for (let i = 0; i < localStorage.length; i++) all.add(localStorage.key(i)); } catch { /* ignore */ }
    return [...all].filter(k => k.startsWith(pre)).map(k => k.slice(pre.length));
  },
  clearAll() { try { Object.keys(localStorage).filter(k => k.startsWith(KEEP)).forEach(k => localStorage.removeItem(k)); } catch { /* ignore */ } keptMem.clear(); },
};
const unsentCount = () => keep.list("v:").length + keep.list("p:").length + keep.list("n:").length;
let outage = false;
function saveFailed(e) {
  if (!outage) toast(`Not saved yet: ${e.message} Your typing is kept on this computer, and WorkDash keeps trying.`, "bad", 12000);
  outage = true; showSaveState();
}
function saveWorked() {
  if (outage && !unsentCount()) { outage = false; toast("Everything is saved now.", "ok"); }
  showSaveState();
}
function showSaveState() {
  const n = unsentCount();
  setStatus(outage && n ? `⚠ ${n} not saved yet · trying again` : `Saved ${new Date().toLocaleTimeString()}`);
}

// ------------------------------------------------------------------ saving visits and patients
const RETRY_MS = [4000, 8000, 15000, 30000];
const SHEET_ROW = ["seq", "log_sig"];                           // bookkeeping: only put back if nobody changed it since
const onServer = new Map();                                     // visit id -> what Google has
const savedAt = new Map();                                      // "v:id" / "n:id" -> [when, what], for a load that was already running
const jobs = new Map();                                         // key -> {timer, busy, again, tries}
function keepVisit(v) {
  const now = pick(v, VISIT_FIELDS), base = onServer.get(v.id);
  if (!base) { keep.set(`v:${v.id}`, { new: true, f: now }); return; }
  const f = Object.fromEntries(VISIT_FIELDS.filter(k => now[k] !== base[k]).map(k => [k, now[k]]));
  keep.set(`v:${v.id}`, { f, b: Object.fromEntries(SHEET_ROW.map(k => [k, base[k]])) });
}
function visitSaved(sent) {
  onServer.set(sent.id, sent); savedAt.set(`v:${sent.id}`, [Date.now(), sent]);
  const v = state.visits.find(x => x.id === sent.id);
  if (v && VISIT_FIELDS.some(k => pick(v, [k])[k] !== sent[k])) keepVisit(v); else keep.del(`v:${sent.id}`);
}
/* Runs one save at a time per item, and again until it works. send() returns false when nothing is left to send. */
function saveJob(key, send, ms) {
  const j = jobs.get(key) || { tries: 0 }; jobs.set(key, j);
  clearTimeout(j.timer); j.send = send;
  const run = async () => {
    if (j.busy) { j.again = true; return; }
    j.busy = true; j.again = false;
    try { if (await j.send() !== false) { j.tries = 0; saveWorked(); } }
    catch (e) { saveFailed(e); clearTimeout(j.timer); j.timer = setTimeout(run, RETRY_MS[Math.min(j.tries++, RETRY_MS.length - 1)]); }
    finally { j.busy = false; if (j.again) run(); }
  };
  j.run = run;
  if (ms) j.timer = setTimeout(run, ms); else return run();
}
function saveVisit(v, now = false) {
  const id = v.id;
  keepVisit(v);
  return saveJob(`v:${id}`, async () => {
    const cur = state.visits.find(x => x.id === id);
    if (!cur) { keep.del(`v:${id}`); return false; }             // removed meanwhile
    const sent = pick(cur, VISIT_FIELDS);
    await api("wd_save", { visit: sent });
    visitSaved(sent);
    if (cur.visit_date === WD.iso(state.date)) queueSync();
  }, now ? 0 : 600);
}
function savePatient(p, visit) {                                 // a patient's details, with the visit they were pasted for
  const key = patientKey(p);
  keep.set(`p:${key}`, pick(p, PATIENT_FIELDS));
  if (visit) keepVisit(visit);
  return saveJob(`p:${key}`, async () => {
    const pat = keep.get(`p:${key}`); if (!pat) return false;
    const cur = visit && state.visits.find(x => x.id === visit.id), sent = cur && pick(cur, VISIT_FIELDS);
    await api("wd_save", { patient: pat, visit: sent || undefined });
    if (JSON.stringify(keep.get(`p:${key}`)) === JSON.stringify(pat)) keep.del(`p:${key}`);
    if (sent) { visitSaved(sent); queueSync(300); }
  });
}
/* After a load: put back what Google doesn't have yet, and send it. */
function restoreKept(startedAt) {
  let n = 0;
  for (const [key, [at, sent]] of savedAt) {                     // saved while the load was running: the reply may be older
    if (at < startedAt) { savedAt.delete(key); continue; }
    if (!key.startsWith("v:")) continue;
    const v = state.visits.find(x => x.id === sent.id);
    if (v) { Object.assign(v, sent); onServer.set(v.id, sent); }
  }
  for (const id of keep.list("v:")) {
    const k = keep.get(`v:${id}`); let v = state.visits.find(x => x.id === id);
    if (!k || (!v && !k.new)) { keep.del(`v:${id}`); continue; }   // the row was removed on another computer
    if (!v) { v = { ...k.f }; state.visits.push(v); }
    else {
      const f = { ...k.f };
      if (k.b && SHEET_ROW.some(x => String(v[x] ?? "") !== k.b[x])) SHEET_ROW.forEach(x => delete f[x]);
      if (k.new && v.log_sig) SHEET_ROW.forEach(x => delete f[x]);
      Object.assign(v, f);
    }
    n++; saveVisit(v, true);
  }
  for (const key of keep.list("p:")) {
    const p = keep.get(`p:${key}`); if (!p) continue;
    const full = { ...p, age: ageNum(p.age) };
    state.patients.set(patientKey(p), full); n++; savePatient(full);
  }
  for (const id of keep.list("n:")) { const note = state.notes.find(x => x.id === id); if (note) { n++; sendNote(id); } }
  return n;
}
function retryNow() { for (const j of jobs.values()) if (j.tries && !j.busy) { clearTimeout(j.timer); j.run(); } }

let loadedScope = null, loadRetry = null, firstLoad = true;
async function loadAll() {
  if (!connected()) { showSetup(); return; }
  clearTimeout(loadRetry);
  if (loadedScope !== scope()) {                                // another sheet: forget the old one's waiting saves here
    for (const j of jobs.values()) clearTimeout(j.timer);
    jobs.clear(); onServer.clear(); savedAt.clear();
    if (loadedScope) { state.visits = []; state.notes = []; state.patients = new Map(); state.print = {}; state.panel = null; state.loaded = false; }
    loadedScope = scope();
  }
  const here = loadedScope, startedAt = Date.now();
  state.loading = true;
  setStatus("Loading…");
  const [boot, sched] = await Promise.allSettled([api("wd_bootstrap"), api("schedule")]);
  if (here !== scope()) return;                                 // the connection was changed meanwhile
  let restored = 0;
  if (boot.status === "fulfilled") {
    state.visits = boot.value.visits.map(v => ({ ...v }));
    onServer.clear(); for (const v of state.visits) onServer.set(v.id, pick(v, VISIT_FIELDS));
    state.notesOn = Array.isArray(boot.value.notes);
    mergeNotes(boot.value.notes || [], startedAt);
    // Patient Records rows; rows typed in by hand may have no hospital no. yet (kept under their name)
    state.patients = new Map(boot.value.patients.filter(p => WD.clean(p.hospital_no) || WD.clean(p.last))
      .map(p => [patientKey(p), { ...p, hospital_no: WD.clean(p.hospital_no), age: ageNum(p.age) }]));
    state.loaded = true;
    restored = restoreKept(startedAt);
    if (restored && firstLoad) toast(`Put back ${restored} change(s) that weren't saved yet. Saving them now.`, "ok", 8000);
    firstLoad = false;
  } else {
    const n = unsentCount();
    toast(`Couldn't load patients: ${boot.reason.message}${n ? ` ${n} unsaved change(s) are safe on this computer and will be sent when Google answers.` : ""}`, "bad", 12000);
    if (/reach Google/.test(boot.reason.message)) loadRetry = setTimeout(() => { if (!dlg.open) loadAll(); }, 30000);
  }
  if (sched.status === "fulfilled") state.schedule = readSchedule(sched.value);
  else toast(`Couldn't load the schedule: ${sched.reason.message}`, "bad", 10000);
  state.loading = false;
  setStatus(boot.status === "fulfilled" ? (restored ? "Saving…" : `Loaded ${new Date().toLocaleTimeString()}`) : "Not loaded");
  renderAll(true);
  if (boot.status === "fulfilled") syncDay();
}

/** The schedule plus where it came from, so the page can always say which tab it reads and decks into. */
const readSchedule = js => ({ ...WD.parseSchedule(js.values, { settings: S }), tab: js.tab || "", file: js.file || "" });

async function reloadSchedule(quiet) {
  try {
    const js = await api("schedule");
    state.schedule = readSchedule(js);
    if (!quiet) toast(`Schedule read: ${state.schedule.days.length} ${WD.dayName()}s.`, "ok");
  } catch (e) { toast(`Couldn't read the schedule: ${e.message}`, "bad"); }
  renderSchedule(); renderPlan();
}

// ------------------------------------------------------------------ patients and visits
const patientKey = p => WD.clean(p.hospital_no) || `name:${WD.nameKey(`${p.last}, ${p.first}`)}`;
const ageNum = a => { const n = parseInt(a, 10); return Number.isFinite(n) ? n : null; };

/* A Patient Records row for a logsheet row that has no hospital no.: same name, and the sex and age
   (when known on both sides) agree. Only used when exactly one record fits - never a guess. */
function matchByName(v) {
  const m = /(\d+)\s*\/\s*([MF])/i.exec(v.age_sex || ""), age = m ? +m[1] : null, sex = m ? m[2].toUpperCase() : "";
  const fits = [...state.patients.values()].filter(p => {
    if (!WD.samePerson(`${p.last}, ${p.first}`, v.name)) return false;
    const ps = WD.clean(p.sex).toUpperCase()[0] || "";
    if (sex && ps && ps !== sex) return false;
    const b = WD.parseDate(p.birthdate), pa = b ? WD.ageOn(b, WD.fromIso(v.visit_date) || state.date) : p.age;
    if (age !== null && pa !== null && pa !== undefined && Math.abs(pa - age) > 1) return false;
    return true;
  });
  return fits.length === 1 ? fits[0] : null;
}

function priorVisits(hno, name, before) {
  const k = WD.nameKey(name);
  return state.visits.filter(v => v.visit_date < before && ((hno && v.hospital_no === hno) || (k && WD.nameKey(v.name) === k)))
    .sort((a, b) => b.visit_date.localeCompare(a.visit_date));
}

function addVisitFor(p, fromSearch) {
  const date = WD.iso(state.date), name = WD.logsheetName(p);
  const dup = todays().find(v => (p.hospital_no && v.hospital_no === p.hospital_no) || (!v.hospital_no && WD.samePerson(v.name, name)));
  if (dup) {
    state.sel = dup.id;
    if (!dup.hospital_no && p.hospital_no) {             // e.g. typed into the sheet: attach the WebHOMIS details to it
      dup.hospital_no = p.hospital_no;
      if (!WD.clean(dup.age_sex)) dup.age_sex = WD.ageSex(p, state.date);
      saveVisit(dup, true);
      toast(`${dup.name}: WebHOMIS details saved in Patient Records and linked to this row.`, "ok", 7000);
    } else toast(`${dup.name} is already on this logsheet.`);
    renderAll(); return null;
  }
  const prior = priorVisits(p.hospital_no, name, date);
  const hasAge = (p.age !== null && p.age !== undefined && p.age !== "") || p.birthdate;
  const v = {
    id: (crypto.randomUUID ? crypto.randomUUID() : `v${Date.now()}${Math.random()}`), visit_date: date,
    seq: String(Math.max(0, ...todays().map(x => +x.seq || 0)) + 1), hospital_no: p.hospital_no || "", name,
    age_sex: hasAge ? WD.ageSex(p, state.date) : (prior[0] ? prior[0].age_sex : WD.ageSex(p, state.date)),
    cc: "", dx: p.dx || (prior[0] ? prior[0].dx : ""), other: prior[0] ? prior[0].other : "",
    nor: (prior.length || /FOLLOW/i.test(`${p.adm_dx || ""} ${p.room || ""}`)) ? "O" : "N", ref_dept: "",
    resident: S.resident, consultant: S.consultant, dispo: S.disposition, followup: S.followup, decked: "",
    log_sig: "new",                      // goes into the first empty row of the OPD Patients block
  };
  state.visits.push(v);
  state.sel = v.id; state.plan = null;
  toast(`Added ${v.name} (${v.age_sex || "?"}, ${v.nor === "O" ? "Old" : "New"}).`, "ok");
  renderAll();
  return v;
}

async function addFromBlock(text) {
  let p;
  try { p = WD.parsePatientBlock(text); } catch (e) { toast(e.message, "warn"); return; }
  rememberPatient(p);
  const v = addVisitFor(p);
  await savePatient(p, v);
}

/* Keeps a pasted WebHOMIS block in Patient Records: blanks are filled from what was saved before, and a
   row typed in by hand (no hospital no. yet) is taken over instead of duplicated. */
function rememberPatient(p) {
  const byName = state.patients.get(patientKey({ last: p.last, first: p.first }));
  const old = state.patients.get(p.hospital_no) || byName || {};
  for (const k of PATIENT_FIELDS) if ((p[k] === "" || p[k] === null || p[k] === undefined) && old[k]) p[k] = old[k];
  if (byName && !byName.hospital_no) state.patients.delete(patientKey(byName));
  state.patients.set(p.hospital_no, p);
  return p;
}

function patientForVisit(v) {
  if (v.hospital_no && state.patients.has(v.hospital_no)) return { patient: { ...state.patients.get(v.hospital_no) }, warn: "", note: "" };
  const hit = !v.hospital_no && matchByName(v);
  if (hit) return { patient: { ...hit, dx: hit.dx || v.dx }, warn: "",
    note: `Details from Patient Records, matched by name${hit.hospital_no ? ` (Hospital No. ${hit.hospital_no})` : ""} - check it is the right patient.` };
  const [last, first] = v.name.split(",").map(s => (s || "").trim());
  const m = /(\d+)\s*\/\s*([MF])/.exec(v.age_sex || "");
  return { patient: { last, first, middle: "", hospital_no: v.hospital_no || "", age: m ? +m[1] : null,
    sex: m ? (m[2] === "M" ? "MALE" : "FEMALE") : "", birthdate: "", address: "", dx: v.dx }, note: "",
    warn: "This patient isn't in Patient Records yet, so hospital no., birthdate and address print blank. Paste their WebHOMIS block below - it's saved in the Patient Records tab of OPD OFFICIAL for every later visit." };
}

/* From the print dialog: a pasted block for this row's patient goes into Patient Records and is linked. */
async function savePatientFromPrint(v, text) {
  let p;
  try { p = WD.parsePatientBlock(text); } catch (e) { toast(e.message, "warn"); return false; }
  if (!WD.samePerson(WD.logsheetName(p), v.name)) {
    toast(`That block is for ${WD.logsheetName(p)}, not ${v.name} - nothing saved.`, "warn", 9000); return false;
  }
  rememberPatient(p);
  v.hospital_no = p.hospital_no;
  await savePatient(p, v);
  if (!keep.get(`p:${patientKey(p)}`)) toast(`Saved in Patient Records: ${WD.logsheetName(p)} · Hospital No. ${p.hospital_no}.`, "ok", 7000);
  return true;
}

// ------------------------------------------------------------------ rendering: logsheet
const COLS = [["name", "w-name"], ["age_sex", "w-s"], ["cc", "w-m"], ["dx", "w-dx"], ["other", "w-m"], ["nor", "w-s"],
  ["ref_dept", "w-m"], ["resident", "w-m"], ["consultant", "w-m"], ["dispo", "w-m"], ["followup", "w-s"]];

function renderLog() {
  const vs = todays();
  $("#log-title").textContent = `OPD logsheet · ${WD.fmt(state.date, "long")} · ${vs.length} patient(s)`;
  $("#log-empty").hidden = vs.length > 0;
  $("#log tbody").innerHTML = vs.map(v => `<tr data-id="${esc(v.id)}" class="${v.id === state.sel ? "sel" : ""}">
    ${linked(v) ? `<td class="num" title="Row ${esc(v.seq)} of this clinic's block in OPD Patients">${esc(v.seq)}</td>`
      : `<td class="num off" title="${v.log_sig === "new" ? "Not in OPD Patients yet" : "Only in WorkDash (from the old program) - not in OPD Patients"}">–</td>`}
    ${COLS.map(([f, cls]) => `<td class="${cls}"><textarea data-f="${f}" rows="1" spellcheck="false">${esc(v[f])}</textarea>${
      f === "followup" && v.decked ? `<div class="decked" title="Decked in the follow-up schedule">Decked ${esc(WD.fmt(WD.fromIso(v.decked), "short"))}</div>` : ""}</td>`).join("")}${timerCell(v)}${noteCell(v)}</tr>`).join("");
  fitCols(); growAll(); tickTimers(); renderReviewCount();
}
const growAll = () => $$("#log textarea").forEach(autoGrow);     // every cell shows its whole text

/* Column widths: the short columns get just enough for their usual words (DISCHARGE, DR AMPATI...),
   and name / complaint / diagnosis / other illness share the rest of the screen width. */
const COL_PX = [30, 0, 46, 0, 0, 0, 40, 60, 82, 82, 88, 74, 92, 64];
const COL_SHARE = { 1: .23, 3: .18, 4: .37, 5: .22 };
function fitCols() {
  const wrap = $(".table-wrap"), table = $("#log");
  if (!wrap || !wrap.clientWidth) return;
  const W = Math.max(wrap.clientWidth, 1120), rest = W - COL_PX.reduce((a, b) => a + b, 0);
  table.style.width = `${W}px`;
  $$("#log col").forEach((c, i) => { c.style.width = `${COL_PX[i] || Math.floor(rest * COL_SHARE[i])}px`; });
}
const linked = v => String(v.log_sig || "").startsWith("[");
const editingLog = () => !!(document.activeElement && document.activeElement.closest && document.activeElement.closest("#log tbody"));
function autoGrow(t) { t.style.height = "auto"; t.style.height = `${t.scrollHeight}px`; }

// ------------------------------------------------------------------ timer: how long each patient is seen
/* timer_secs = minutes already counted (in seconds), timer_start = when the running stretch began. Both are
   saved with the visit, so a timer keeps counting through a reload or on another computer. One runs at a time. */
const LONG_SECS = 2 * 3600;                                     // probably forgotten
const timerSecs = v => (+v.timer_secs || 0) + (v.timer_start ? Math.max(0, Math.floor((Date.now() - Date.parse(v.timer_start)) / 1000)) : 0);
const clock = s => { const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = String(s % 60).padStart(2, "0"); return h ? `${h}:${String(m).padStart(2, "0")}:${x}` : `${m}:${x}`; };
function timerCell(v) {
  const on = !!v.timer_start;
  return `<td class="timer ${on ? "on" : ""}"><button data-timer title="${on ? "Pause" : "Start"} the timer" aria-label="${on ? "Pause" : "Start"} timer for ${esc(v.name)}">${on ? "❚❚" : "▶"}</button><button data-timer-edit class="clock" title="Click to correct the minutes">${clock(timerSecs(v))}</button></td>`;
}
function stopTimer(v) { v.timer_secs = String(timerSecs(v)); v.timer_start = ""; saveVisit(v, true); }
function toggleTimer(v) {
  if (v.timer_start) stopTimer(v);
  else {
    state.visits.filter(x => x.timer_start && x.id !== v.id).forEach(stopTimer);      // the last patient's time ends here
    v.timer_start = new Date().toISOString(); saveVisit(v, true);
  }
  renderLog();
}
function editTimer(v) {
  const now = Math.round(timerSecs(v) / 60);
  const ans = prompt(`Minutes spent with ${v.name} (0 clears it):`, String(now));
  if (ans === null) return;
  const m = Number(ans.trim());
  if (!ans.trim() || !Number.isFinite(m) || m < 0 || m > 1440) { toast("Type the minutes as a number, like 15.", "warn"); return; }
  v.timer_secs = String(Math.round(m * 60)); v.timer_start = ""; saveVisit(v, true); renderLog();
}
function tickTimers() {
  const vs = todays();
  for (const td of $$("#log td.timer.on")) {
    const v = vs.find(x => x.id === td.closest("tr").dataset.id); if (!v) continue;
    const s = timerSecs(v); $(".clock", td).textContent = clock(s); td.classList.toggle("long", s > LONG_SECS);
  }
  const done = vs.map(timerSecs).filter(s => s > 0), sum = done.reduce((a, b) => a + b, 0);
  $("#count").textContent = `${vs.length} today · ${vs.filter(v => v.nor === "N").length} new` + (done.length ? ` · avg ${Math.max(1, Math.round(sum / done.length / 60))} min/patient` : "");
}

// ------------------------------------------------------------------ patient notes: side panel and review flag
/* One note per patient (history, PE, medications, plans, flag), kept in the "Patient Notes" tab of the
   Google Sheet. Only the fields that were edited are sent, so two computers don't undo each other. */
const NOTE_FIELDS = [["history", "Previous history", 5], ["pe", "Physical / neuro exam", 5], ["meds", "Medications", 5], ["plans", "Future plans", 4]];
const hnoOf = v => v.hospital_no || (matchByName(v) || {}).hospital_no || "";
function findNote(hno, name) {
  if (hno) { const n = state.notes.find(x => x.hospital_no === hno); if (n) return n; }
  const same = state.notes.filter(x => !(hno && x.hospital_no) && WD.nameKey(x.name) === WD.nameKey(name));
  return same.length === 1 ? same[0] : null;                     // two patients with one name: never guess
}
const noteOf = v => findNote(hnoOf(v), v.name);
const hasNote = n => !!n && NOTE_FIELDS.some(([f]) => WD.clean(n[f]));
const newId = () => crypto.randomUUID ? crypto.randomUUID() : `n${Date.now()}${Math.random()}`;
const blankNote = (id, hno, name) => ({ id, hospital_no: hno || "", name, history: "", pe: "", meds: "", plans: "", flag: "", flagged_at: "", updated: "" });
function mergeNotes(rows, startedAt) {
  state.notes = rows.map(n => ({ ...n }));
  const put = (id, hno, name, f) => {
    let n = state.notes.find(x => x.id === id);
    if (!n) { n = blankNote(id, hno, name); state.notes.push(n); }
    Object.assign(n, f);
  };
  for (const [key, [at, x]] of savedAt) if (key.startsWith("n:") && at >= startedAt) put(key.slice(2), x.hospital_no, x.name, x.f);
  for (const id of keep.list("n:")) { const k = keep.get(`n:${id}`); if (k) put(id, k.hospital_no, k.name, k.f); }     // typed, not saved yet
}
function noteCell(v) {
  const n = noteOf(v), on = n && n.flag === "1";
  return `<td class="notes"><button data-flag class="flag ${on ? "on" : ""}" aria-pressed="${!!on}" title="${on ? "Flagged to review - click to clear" : "Flag to review later"}">⚑</button><button data-notes class="${hasNote(n) ? "has" : ""}" title="${hasNote(n) ? "Open this patient's notes" : "Add notes"}">✎</button></td>`;
}
function ensureNote(hno, name) {
  let n = findNote(hno, name);
  if (!n) { n = blankNote(newId(), hno, name); state.notes.push(n); }
  if (hno && !n.hospital_no) { n.hospital_no = hno; queueNote(n, { hospital_no: hno }); }
  return n;
}
function queueNote(n, fields, now = false) {
  Object.assign(n, fields);
  const k = keep.get(`n:${n.id}`);
  keep.set(`n:${n.id}`, { hospital_no: n.hospital_no, name: n.name, f: { ...(k ? k.f : {}), ...fields } });
  noteStatus("Saving…");
  sendNote(n.id, now ? 0 : 900);
}
function sendNote(id, ms = 0) {
  const key = `n:${id}`;
  return saveJob(key, async () => {
    const k = keep.get(key);
    if (!k) return false;
    try { await api("note_save", { note: { id, hospital_no: k.hospital_no, name: k.name, ...k.f } }); }
    catch (e) {
      if (/unknown action/.test(e.message)) {                    // retrying won't help until the script is updated
        noteStatus("Not saved - update the Google script first", true);
        toast("Notes can't be saved yet: the Google script is an older version. See Settings → Set up / update the Google script.", "bad", 9000);
        return false;
      }
      noteStatus("Not saved yet - kept on this computer, trying again…", true); throw e;
    }
    const now = keep.get(key), left = Object.fromEntries(Object.entries(now ? now.f : {}).filter(([f, x]) => x !== k.f[f]));   // typed meanwhile
    savedAt.set(key, [Date.now(), k]);
    if (Object.keys(left).length) keep.set(key, { ...now, f: left }); else keep.del(key);
    noteStatus(Object.keys(left).length ? "Saving…" : `Saved ${new Date().toLocaleTimeString()}`);
  }, ms);
}
function noteStatus(t, bad) { const el = $("#note-status"); if (el) { el.textContent = t; el.classList.toggle("bad", !!bad); } }
function toggleFlag(hno, name) {
  if (!state.loaded) { toast("Wait until the patients have loaded.", "warn"); return; }
  const n = ensureNote(hno, name), on = n.flag !== "1";
  queueNote(n, { flag: on ? "1" : "", flagged_at: on ? WD.iso(WD.today()) : "" }, true);
  renderLog(); renderPanel();
}
const flagged = () => state.notes.filter(n => n.flag === "1").sort((a, b) => (b.flagged_at || "").localeCompare(a.flagged_at || "") || a.name.localeCompare(b.name));
function renderReviewCount() { const n = flagged().length; $("#review-n").textContent = n; $("#btn-review").classList.toggle("on", n > 0); }

function openPanel(p) { state.panel = p; renderPanel(); }
function renderPanel() {
  const el = $("#panel"), p = state.panel;
  el.hidden = !p; document.body.classList.toggle("panel-open", !!p);
  renderReviewCount();
  if (!p) { el.innerHTML = ""; return; }
  if (!state.loaded) {                                          // no empty boxes to type in before the real note is here
    el.innerHTML = `<div class="row"><h2>${p.list ? "For review" : esc(p.name)}</h2><span class="grow"></span><button data-close-panel class="link" aria-label="Close">✕</button></div>
      <div class="hint">${state.loading ? "Loading this from Google…" : "Notes open when Google answers."}</div>`;
    return;
  }
  if (p.list) {
    const fs = flagged();
    el.innerHTML = `<div class="row"><h2>For review · ${fs.length}</h2><span class="grow"></span><button data-close-panel class="link" aria-label="Close">✕</button></div>` +
      (fs.length ? fs.map(n => `<div class="rev"><button class="open" data-open-note="${esc(n.id)}"><b>${esc(n.name)}</b><span>${n.hospital_no ? `No. ${esc(n.hospital_no)} · ` : ""}flagged ${esc(n.flagged_at ? WD.fmt(WD.fromIso(n.flagged_at), "short") : "")}</span>${WD.clean(n.plans) ? `<span class="plan">${esc(n.plans.slice(0, 120))}</span>` : ""}</button>
        <button class="done" data-unflag="${esc(n.id)}" title="Reviewed - clear the flag">✓ Done</button></div>`).join("")
        : '<div class="hint">Nobody is flagged. Click ⚑ beside a patient to review them later.</div>');
    return;
  }
  const n = findNote(p.hno, p.name) || {}, on = n.flag === "1";
  const past = priorVisits(p.hno, p.name, "9999");
  el.innerHTML = `<div class="row"><h2>${esc(p.name)}</h2><span class="grow"></span><button data-close-panel class="link" aria-label="Close">✕</button></div>
    <div class="row"><span class="hint">${[p.age_sex, p.hno && `No. ${p.hno}`].filter(Boolean).map(esc).join(" · ") || "No hospital no. yet"}</span><span class="grow"></span>
      <button id="panel-flag" class="${on ? "on" : ""}" aria-pressed="${on}">⚑ ${on ? "Flagged for review" : "Flag for review"}</button></div>
    ${state.notesOn ? "" : '<div class="sync-line warn">The Google script needs its update before notes can be saved.</div>'}
    ${NOTE_FIELDS.map(([f, label, rows]) => `<label class="f">${label}<textarea data-note="${f}" rows="${rows}">${esc(n[f])}</textarea></label>`).join("")}
    <div id="note-status" class="hint">${n.id && keep.get(`n:${n.id}`) ? "Saving…" : n.updated ? "Saves by itself." : "Saves by itself as you type."}</div>
    <h2>Visits · ${past.length}</h2>${past.slice(0, 12).map(r => `<div class="hist"><b>${esc(r.visit_date)}</b> · ${esc(r.dx || "-")} · FU ${esc(r.followup || "-")}${timerSecs(r) ? ` · ${Math.max(1, Math.round(timerSecs(r) / 60))} min` : ""}</div>`).join("") || '<div class="hint">None on record.</div>'}`;
}
const panelFor = v => ({ hno: hnoOf(v), name: v.name, age_sex: v.age_sex });

// ------------------------------------------------------------------ rendering: follow-up planner
function loadFollowupInputs() {
  const v = selected();
  $("#fu-title").textContent = v ? `Follow-up · ${v.name}` : "Follow-up";
  if (v) {
    const [m, w] = WD.parseFollowup(v.followup || "") || [0, 0];
    $("#fu-months").value = m; $("#fu-weeks").value = w;
  }
}

function renderPlan() {
  const v = selected(), plan = state.plan, el = $("#plan");
  if (!v) { el.innerHTML = '<div class="hint">Click a patient on the logsheet.</div>'; return; }
  if (!state.schedule) { el.innerHTML = '<div class="warn">No schedule loaded yet.</div>'; return; }
  let h = "";
  if (v.decked) h += `<div class="ok">Decked on ${esc(fmtDay(WD.fromIso(v.decked)))}.</div>`;
  if (plan && plan.name === v.name) {
    h += `<div>Target: ${esc(fmtDay(plan.target))}</div>`;
    h += plan.warnings.map(w => `<div class="warn">⚠ ${esc(w)}</div>`).join("");
    if (plan.chosen) {
      const d = plan.chosen, again = !!(v.decked || plan.already.length);
      h += `<button class="deck primary ${again ? "again" : ""}" data-deck="${WD.iso(d.date)}">${again ? "Deck again" : "Deck"} on ${esc(fmtDay(d.date))} (${d.names.length} → ${d.names.length + 1})</button>`;
    }
    const others = plan.options.filter(d => d !== plan.chosen);
    if (others.length) {
      h += '<div class="hint">Or pick another:</div><div class="opts">' + others.map(d => {
        const tone = d.names.length < S.prefer_below ? "ok-c" : d.names.length < S.hard_cap ? "busy-c" : "full-c";
        return `<button class="opt ${tone}" data-deck="${WD.iso(d.date)}">${esc(WD.fmt(d.date, "short"))} · ${d.names.length}</button>`;
      }).join("") + "</div>";
    }
  }
  el.innerHTML = h;
}

function renderHistory() {
  const v = selected(), card = $("#card-hist");
  if (!v) { card.hidden = true; return; }
  const rows = priorVisits(v.hospital_no, v.name, WD.iso(state.date));
  card.hidden = false;
  card.innerHTML = `<h2>Past visits · ${rows.length}</h2>` + (rows.length
    ? rows.slice(0, 8).map(r => `<div class="hist">${esc(r.visit_date)} · ${esc(r.dx || "-")} · FU ${esc(r.followup || "-")}</div>`).join("")
    : '<div class="hint">First visit on record.</div>');
}

// ------------------------------------------------------------------ rendering: schedule list
function renderSchedule() {
  const card = $("#card-sched"), sch = state.schedule;
  if (!sch) { card.innerHTML = '<h2>Follow-up schedule</h2><div class="hint">No schedule loaded.</div>'; return; }
  const colors = { ok: "var(--bar-ok)", busy: "var(--bar-busy)", full: "var(--bar-full)" };
  const now = state.date, nowIso = WD.iso(now), [openIso, newName] = state.justDecked || [null, ""];
  let year = null, marked = false;
  const parts = [];
  for (const d of sch.days) {
    if (d.date.getFullYear() !== year) { year = d.date.getFullYear(); parts.push(`<div class="yr">${year}</div>`); }
    const n = d.names.length, tone = n < S.prefer_below ? "ok" : n < S.hard_cap ? "busy" : "full";
    const di = WD.iso(d.date), cls = d.date < now ? "past" : (di === nowIso ? "today" : "");
    let next = "";
    if (d.date >= now && !marked) { next = " data-next"; marked = true; }
    const body = n ? `<ul>${d.names.map(([r, nm]) => `<li class="${newName && di === openIso && nm === newName ? "new" : ""}"><span class="rw">row ${r}</span>${esc(nm)}</li>`).join("")}</ul>`
      : '<div class="none">No patients yet.</div>';
    parts.push(`<details class="${cls}"${next}${di === openIso ? " open" : ""}><summary><span class="chev">▶</span>` +
      `<span>${esc(WD.fmt(d.date, "short"))}</span><span class="bar"><i style="width:${Math.min(n / 12, 1) * 100}%;background:${colors[tone]}"></i></span>` +
      `<span class="n">${n}</span>${d.blocked ? `<span class="blk">⛔ ${esc(d.blocked)}</span>` : ""}</summary>${body}</details>`);
  }
  const probs = WD.scheduleProblems(sch, S, now);
  card.innerHTML = `<div class="row"><h2>Follow-up schedule</h2><span class="grow"></span><span class="hint">${sch.days.length} ${WD.dayName()}s · click a date</span></div>
    ${sch.tab ? `<div class="hint">Reads and decks into the tab <b>${esc(sch.tab)}</b>${sch.file ? ` in ${esc(sch.file)}` : ""}</div>` : ""}
    <div class="sched" id="sched-list">${parts.join("")}</div>
    ${probs.length ? `<details class="problems"><summary>Schedule problems (${probs.length})</summary>${probs.map(p => `<div>${esc(p)}</div>`).join("")}</details>` : ""}`;
  requestAnimationFrame(() => {
    const c = $("#sched-list"), el = c && (c.querySelector("details[open]") || c.querySelector("[data-next]"));
    if (!el) return;
    // Land on a row edge, just under the sticky year label, so no row shows half-hidden behind it.
    // Show one past clinic day above "next" for context, unless a just-decked date is open.
    const prev = !el.open && el.previousElementSibling && el.previousElementSibling.tagName === "DETAILS" ? el.previousElementSibling : null;
    const target = prev || el, yr = c.querySelector(".yr");
    c.scrollTop = Math.max(0, target.offsetTop - (yr ? yr.offsetHeight : 0));
  });
}

function renderAll(withSchedule) {
  renderLog(); loadFollowupInputs(); renderPlan(); renderHistory();
  if (withSchedule) renderSchedule();
  $("#btn-plan").textContent = `Find ${WD.dayName()}`;
  if (!$("#panel").contains(document.activeElement)) renderPanel();          // never under someone's typing
  $("#mode").hidden = !S.demo;
}

// ------------------------------------------------------------------ actions
function plan() {
  const v = selected();
  if (!v || !state.schedule) { renderPlan(); return; }
  const m = +$("#fu-months").value || 0, w = +$("#fu-weeks").value || 0;
  try { state.plan = WD.planFollowup(state.schedule, v.name, m, w, state.date, S); }
  catch (e) { toast(e.message, "warn"); state.plan = null; }
  const fu = WD.formatFollowup(m, w), cur = WD.parseFollowup(v.followup || "");
  if (fu && !(cur && cur[0] === m && cur[1] === w)) { v.followup = fu; saveVisit(v); renderLog(); }
  renderPlan();
}

async function deck(dayIso) {
  const v = selected(), day = state.schedule && state.schedule.days.find(d => WD.iso(d.date) === dayIso);
  if (!v || !day || !day.free_row) return;
  $$("#plan button").forEach(b => { b.disabled = true; });
  try {
    const res = await api("deck", { col: day.col, row: day.free_row, name: v.name, header: day.header });
    WD.addToSchedule(day, day.free_row, v.name, S);
    v.decked = dayIso;
    state.plan = null;
    state.justDecked = [dayIso, v.name];
    toast(`Decked ${v.name} on ${fmtDay(day.date)} (${res.cell}).`, "ok");
    saveVisit(v, true);
    renderAll(true);
  } catch (e) {
    toast(`Not decked: ${e.message}`, "bad", 9000);
    reloadSchedule(true);
  }
}

function forgetVisit(id) { const j = jobs.get(`v:${id}`); if (j) { clearTimeout(j.timer); j.tries = 0; } keep.del(`v:${id}`); keep.del(`f:${id}`); }
function removeSelected() {
  const v = selected();
  if (!v) { toast("Click a row first.", "warn"); return; }
  const inSheet = linked(v);
  if (!confirm(inSheet ? `Remove ${v.name} from this logsheet?\n\nRow ${v.seq} of this clinic's block in OPD Patients will be emptied too.`
                       : `Remove ${v.name} from this logsheet?`)) return;
  state.visits = state.visits.filter(x => x.id !== v.id);
  forgetVisit(v.id);
  state.sel = null; state.plan = null;
  renderAll();
  if (inSheet) { sync.clears.push({ date: v.visit_date, seq: v.seq, name: v.name }); queueSync(200); }
  api("wd_delete", { id: v.id }).then(() => toast(`Removed ${v.name}.`)).catch(e => toast(`Not removed from WorkDash's records: ${e.message}`, "bad"));
}

function search(q) {
  const out = $("#search-results");
  q = WD.clean(q);
  if (q.length < 2) { out.innerHTML = ""; return; }
  let known = [], hist = [];
  if (/^\d+$/.test(q)) known = [...state.patients.values()].filter(p => p.hospital_no.startsWith(q)).slice(0, 12);
  else {
    const last = WD.nameKey(q.includes(",") ? q : q.replace(" ", ", ")).split("|")[0];
    known = [...state.patients.values()].filter(p => WD.nameKey(WD.logsheetName(p)).startsWith(last)).slice(0, 12);
    const seen = new Set(known.map(p => WD.nameKey(WD.logsheetName(p)))), byKey = new Map();
    for (const v of state.visits) {
      const k = WD.nameKey(v.name);
      if (!k.startsWith(last) || seen.has(k)) continue;
      const cur = byKey.get(k) || { name: v.name, n: 0, last: "" };
      cur.n++; if (v.visit_date > cur.last) cur.last = v.visit_date;
      byKey.set(k, cur);
    }
    hist = [...byKey.values()].slice(0, 12);
  }
  out.innerHTML = known.map(p => `<div class="hit"><span class="who">${esc(WD.logsheetName(p))} · ${esc(p.hospital_no || "no hospital no.")} · ${esc(p.dx || "")}</span>
      <button class="link" data-add-key="${esc(patientKey(p))}">Add</button><button class="link" data-raw-key="${esc(patientKey(p))}">RawData block</button></div>`).join("")
    + hist.map(h => `<div class="hit"><span class="who">${esc(h.name)} · ${h.n} visit(s), last ${esc(h.last)}</span>
      <button class="link" data-add-name="${esc(h.name)}">Add</button></div>`).join("")
    || '<div class="hint">No match. Copy their block from WebHOMIS.</div>';
}

// ------------------------------------------------------------------ print forms
function printState(v) {
  if (!state.print[v.id]) {
    const k = keep.get(`f:${v.id}`) || {};
    state.print[v.id] = { lab: false, rx: true, s2: false, other: "", rx_meds: "", s2_meds: "", rx_alone: false, ...(k.st || {}), tests: new Set(k.st ? k.st.tests : []) };
  }
  return state.print[v.id];
}
const keepPrint = v => keep.set(`f:${v.id}`, { t: Date.now(), st: { ...printState(v), tests: [...printState(v).tests] } });
function dropOldPrints() { for (const id of keep.list("f:")) { const k = keep.get(`f:${id}`); if (!k || Date.now() - k.t > FORMS_DAYS * 864e5) keep.del(`f:${id}`); } }
function openPrint() {
  const v = selected();
  if (!v) { toast("Click a patient on the logsheet first.", "warn"); return; }
  const st = printState(v);
  const { warn, note } = patientForVisit(v);
  const fu = v.followup ? `Prints the follow-up: ${esc(v.followup)}${v.decked ? ` (decked ${esc(WD.fmt(WD.fromIso(v.decked), "short"))})` : ""}` : "No follow-up set on the logsheet.";
  const testBoxes = Forms.LAB_SECTIONS.map(([skey, title]) => `<h5>${esc(title)}</h5>` + Forms.LAB_ITEMS.filter(i => i.skey === skey && !i.plain)
    .map(i => `<label><input type="checkbox" data-test="${i.key}" ${st.tests.has(i.key) ? "checked" : ""}>${esc(i.label)}</label>`).join("")).join("");
  openDialog(`
    <h3>Print forms · ${esc(v.name)}</h3>
    ${warn ? `<div class="box needs-details"><div class="warn">⚠ ${esc(warn)}</div>
      <textarea id="p-block" rows="3" placeholder="Paste the WebHOMIS Patient Information block here (Hospital No. : … Diagnosis :)"></textarea></div>` : ""}
    ${note ? `<div class="hint">ⓘ ${esc(note)}</div>` : ""}
    <div class="checks">
      <label><input type="checkbox" id="p-lab" ${st.lab ? "checked" : ""}> Lab request</label>
      <label><input type="checkbox" id="p-rx" ${st.rx ? "checked" : ""}> Rx + Med Cert</label>
      <label><input type="checkbox" id="p-s2" ${st.s2 ? "checked" : ""}> S2 Rx (triplicate)</label>
    </div>
    <div class="box" id="box-lab">
      <h4>Lab request</h4>
      <div id="lab-sum" class="small"></div>
      <div class="panels">Panels: ${Object.keys(Forms.LAB_PANELS).map(n => `<button type="button" data-panel="${n}">${n}</button>`).join("")}
        <button type="button" class="link" id="lab-clear">Clear</button></div>
      <details><summary class="small">All tests</summary><div class="tests">${testBoxes}</div></details>
      <div class="row"><input type="text" id="p-other" placeholder="Other test/s" value="${esc(st.other)}">
        <select id="p-perpage" style="width:200px"><option value="1">1 per page</option><option value="2">2 per page (Legal only)</option></select></div>
    </div>
    <div class="box" id="box-rx">
      <h4>Rx + Request for Medical Certificate</h4>
      <textarea id="p-rxmeds" rows="4" placeholder="Rx - leave blank to write by hand">${esc(st.rx_meds)}</textarea>
      ${WD.clean((noteOf(v) || {}).meds) ? '<div><button type="button" class="link" id="p-usemeds">Copy from this patient\'s Medications notes</button> <span class="hint">Check the list before printing.</span></div>' : ""}
      <div class="row"><label><input type="checkbox" id="p-rxalone" ${st.rx_alone ? "checked" : ""}> Second Rx instead of the Med Cert</label><span class="grow"></span><span class="hint">${fu}</span></div>
    </div>
    <div class="box" id="box-s2">
      <h4>S2 Rx - Original, Duplicate, Triplicate</h4>
      <textarea id="p-s2meds" rows="3" placeholder="S2 Rx - leave blank to write by hand">${esc(st.s2_meds)}</textarea>
      <div class="row"><select id="p-layout" style="width:280px"><option value="3 across">3 across (Official Triplicate)</option><option value="2x2">2x2, bigger (4th = regular Rx)</option></select>
        <span class="hint">Prints ${esc(S.prescriber)} · Lic. ${esc(S.license_no)} · S2 ${esc(S.s2_no)} - change in Settings.</span></div>
    </div>
    <div class="row"><select id="p-paper" style="width:150px" aria-label="Paper">${Object.keys(Forms.PAPERS).map(p => `<option>${p}</option>`).join("")}</select>
      <select id="p-orient" style="width:230px" aria-label="Rx + Med Cert direction"><option value="landscape">Rx + Med Cert: landscape</option><option value="portrait">Rx + Med Cert: portrait</option></select>
      <span class="grow"></span><button type="button" data-close>Cancel</button><button type="button" class="primary" id="p-go">Print</button></div>`, d => {
    $("#p-perpage", d).value = String(S.lab_per_page); $("#p-layout", d).value = S.s2_layout; $("#p-paper", d).value = S.paper; $("#p-orient", d).value = S.rx_orient;
    const sync = () => {
      st.lab = $("#p-lab", d).checked; st.rx = $("#p-rx", d).checked; st.s2 = $("#p-s2", d).checked;
      $("#box-lab", d).hidden = !st.lab; $("#box-rx", d).hidden = !st.rx; $("#box-s2", d).hidden = !st.s2;
      const keys = [...st.tests].sort((a, b) => Forms.LAB_ITEMS.findIndex(i => i.key === a) - Forms.LAB_ITEMS.findIndex(i => i.key === b));
      $("#lab-sum", d).textContent = keys.length ? `${keys.length} ticked: ${keys.map(k => Forms.LAB_LABELS[k]).join(", ")}` : "Nothing ticked yet - pick a panel or open All tests.";
    };
    d.oninput = async ev => {
      const t = ev.target;
      if (t.id === "p-block") {                           // details pasted for this patient -> Patient Records
        if (WD.looksLikePatientBlock(t.value) && await savePatientFromPrint(v, t.value)) { renderAll(); openPrint(); }
        return;
      }
      if (t.dataset.test) { t.checked ? st.tests.add(t.dataset.test) : st.tests.delete(t.dataset.test); }
      if (t.id === "p-other") st.other = t.value;
      if (t.id === "p-rxmeds") st.rx_meds = t.value;
      if (t.id === "p-s2meds") st.s2_meds = t.value;
      if (t.id === "p-rxalone") st.rx_alone = t.checked;
      if (t.id === "p-perpage") { S.lab_per_page = +t.value; saveSettings(); }
      if (t.id === "p-layout") { S.s2_layout = t.value; saveSettings(); }
      if (t.id === "p-paper") { S.paper = t.value; saveSettings(); }
      if (t.id === "p-orient") { S.rx_orient = t.value; saveSettings(); }
      sync(); keepPrint(v);
    };
    d.onclick = ev => {
      const t = ev.target;
      if (t.dataset.panel) { Forms.LAB_PANELS[t.dataset.panel].forEach(k => { st.tests.add(k); const cb = d.querySelector(`[data-test="${k}"]`); if (cb) cb.checked = true; }); sync(); }
      if (t.id === "lab-clear") { st.tests.clear(); $$("[data-test]", d).forEach(cb => { cb.checked = false; }); sync(); }
      if (t.id === "p-usemeds") { st.rx_meds = $("#p-rxmeds", d).value = noteOf(v).meds; }
      if (t.dataset.panel || t.id === "lab-clear" || t.id === "p-usemeds") keepPrint(v);
      if (t.id === "p-go") doPrint(v, st);
      if (t.hasAttribute("data-close")) closeDialog();
    };
    sync();
  });
}

function doPrint(v, st) {
  if (!st.lab && !st.rx && !st.s2) { toast("Tick at least one form.", "warn"); return; }
  if (st.lab && !st.tests.size && !st.other.trim()) toast("No lab tests ticked - the request will print blank.", "warn");
  if ((st.rx || st.s2) && !S.license_no) toast("Your prescriber details are blank - add them in Settings (⚙).", "warn", 8000);
  if (st.s2 && !S.s2_no) toast("Your S2 No. is blank - add it in Settings (⚙).", "warn", 8000);
  const { patient } = patientForVisit(v);
  const html = Forms.buildHtml(v, patient, S, { date: state.date, lab: st.lab, lab_tests: st.tests, lab_other: st.other,
    rx: st.rx, rx_meds: st.rx_meds, rx_alone: st.rx_alone, s2: st.s2, s2_meds: st.s2_meds, base: location.href });
  closeDialog();
  Forms.print(html);
  toast(`Print dialog opening - check the printer and ${S.paper.split(" ")[0]} paper, then press Print.`, "ok", 6000);
}

function printCensus() {
  const vs = todays();
  if (!vs.length) { toast("No patients on this logsheet yet.", "warn"); return; }
  Forms.print(Forms.censusHtml(vs, S, { date: state.date, base: location.href }));
}

/* Everyone on the logsheet in one print job, using what was typed for each patient in Print forms. */
const printAll = { rx: true, lab: true, collate: true, copies: 1, skip: new Set() };
function openPrintAll() {
  const vs = todays(), o = printAll;
  if (!vs.length) { toast("No patients on this logsheet yet.", "warn"); return; }
  const row = v => {
    const st = printState(v), { patient, warn } = patientForVisit(v), bits = [];
    bits.push(st.rx_meds.trim() ? "Rx typed" : "Rx blank");
    bits.push(st.tests.size || st.other.trim() ? `${st.tests.size + (st.other.trim() ? 1 : 0)} lab test(s)` : "no lab tests ticked");
    if (warn || !patient.hospital_no) bits.push("⚠ details missing");
    return `<div class="pa-row"><label><input type="checkbox" data-pa="${esc(v.id)}" ${o.skip.has(v.id) ? "" : "checked"}> <b>${esc(v.name)}</b></label><span class="hint">${bits.join(" · ")}</span><button type="button" class="link" data-pa-edit="${esc(v.id)}">Fill in</button></div>`;
  };
  openDialog(`<h3>Print all · ${esc(WD.fmt(state.date, "long"))}</h3>
    <div class="checks"><label><input type="checkbox" id="pa-rx" ${o.rx ? "checked" : ""}> Rx + Med Cert</label><label><input type="checkbox" id="pa-lab" ${o.lab ? "checked" : ""}> Lab request</label></div>
    <div class="box"><h4>Order</h4>
      <label><input type="radio" name="pa-order" value="1" ${o.collate ? "checked" : ""}> <b>Collated</b> - each patient's Rx + Med Cert and Lab together, then the next patient</label>
      <label><input type="radio" name="pa-order" value="0" ${o.collate ? "" : "checked"}> <b>By form</b> - everyone's Rx + Med Cert first, then everyone's Lab</label></div>
    <div class="box"><h4>Patients</h4>${vs.map(row).join("")}</div>
    <div class="row"><select id="pa-paper" style="width:150px" aria-label="Paper">${Object.keys(Forms.PAPERS).map(p => `<option ${p === S.paper ? "selected" : ""}>${p}</option>`).join("")}</select>
      <label class="row">Copies <input type="number" id="pa-copies" min="1" max="5" value="${o.copies}" style="width:64px"></label>
      <span class="grow"></span><span id="pa-n" class="hint"></span><button type="button" data-close>Cancel</button><button type="button" class="primary" id="pa-go">Print</button></div>`, d => {
    const chosen = () => vs.filter(v => !o.skip.has(v.id));
    const count = () => { const n = chosen().length * ((o.rx ? 1 : 0) + (o.lab ? 1 : 0)) * o.copies; $("#pa-n", d).textContent = `${n} page(s)`; $("#pa-go", d).disabled = !n; };
    d.oninput = ev => {
      const t = ev.target;
      if (t.dataset.pa) t.checked ? o.skip.delete(t.dataset.pa) : o.skip.add(t.dataset.pa);
      if (t.id === "pa-rx") o.rx = t.checked;
      if (t.id === "pa-lab") o.lab = t.checked;
      if (t.name === "pa-order") o.collate = t.value === "1";
      if (t.id === "pa-copies") o.copies = Math.min(5, Math.max(1, parseInt(t.value, 10) || 1));
      if (t.id === "pa-paper") { S.paper = t.value; saveSettings(); }
      count();
    };
    d.onclick = ev => {
      const t = ev.target;
      if (t.hasAttribute("data-close")) closeDialog();
      if (t.dataset.paEdit) { state.sel = t.dataset.paEdit; state.plan = null; renderAll(); openPrint(); }
      if (t.id === "pa-go") {
        if (o.lab && !S.license_no) toast("Your prescriber details are blank - add them in Settings (⚙).", "warn", 8000);
        const jobs = chosen().map(v => { const st = printState(v); return { visit: v, patient: patientForVisit(v).patient,
          o: { date: state.date, rx: o.rx, rx_meds: st.rx_meds, rx_alone: st.rx_alone, lab: o.lab, lab_tests: st.tests, lab_other: st.other } }; });
        const html = Forms.buildMany(jobs, S, { collate: o.collate, copies: o.copies, base: location.href });
        closeDialog(); Forms.print(html);
      }
    };
    count();
  });
}

// ------------------------------------------------------------------ two-way sync with OPD Patients
/* The clinic's block in OPD Patients (found by its DATE row, wherever it has moved) and this
   logsheet are kept the same: typing in either place shows up in the other. See WD.planDaySync. */
const sync = { busy: false, again: false, loud: false, clears: [], last: 0, timer: null, renderLater: false };
function queueSync(ms = 1500) { clearTimeout(sync.timer); sync.timer = setTimeout(() => syncDay(), ms); }
function setSyncLine(html, kind = "") { const el = $("#sync-line"); el.className = `sync-line ${kind}`; el.innerHTML = html; }
const logObj = v => Object.fromEntries(WD.LOG_FIELDS.map(f => [f, WD.clean(v[f])]));

async function addBlock() {
  const dateIso = WD.iso(state.date);
  try { await api("log_new", { date_iso: dateIso }); toast(`Added a block for ${fmtDay(state.date)} in OPD Patients.`, "ok"); syncDay(); }
  catch (e) { toast(`Not added: ${e.message}`, "bad", 9000); }
}

function guessHno(name) {
  const k = WD.nameKey(name), found = new Set();
  if (!k) return "";
  for (const p of state.patients.values()) if (WD.nameKey(WD.logsheetName(p)) === k) found.add(p.hospital_no);
  for (const v of state.visits) if (v.hospital_no && WD.nameKey(v.name) === k) found.add(v.hospital_no);
  return found.size === 1 ? [...found][0] : "";
}

async function syncDay(loud = false) {
  if (!connected() || state.loading) return;
  if (sync.busy) { sync.again = true; sync.loud = sync.loud || loud; return; }
  sync.busy = true;
  const dateIso = WD.iso(state.date), day = fmtDay(state.date);
  try {
    const blk = await api("log_get", { date_iso: dateIso });
    if (WD.iso(state.date) !== dateIso) return;              // the date was changed meanwhile
    if (!blk.found) {
      const msg = `Not linked to the Google Sheet: OPD Patients has no block dated ${esc(day)}` +
        (blk.latest_display ? ` (its newest block, C37, is ${esc(blk.latest_display)})` : "") +
        `. Add this clinic's block there and WorkDash fills it in.`;
      setSyncLine(msg + (blk.can_add ? ' <button id="btn-newblock" type="button">Add it for me</button>' : ""), "warn");
      if (loud) toast(msg.replace(/<[^>]+>/g, ""), "warn", 10000);
      return;
    }
    const rows = `${blk.first_row}–${blk.first_row + 11}`;
    if (blk.copied) {
      const msg = `Waiting: the OPD Patients block for ${esc(day)} still has the last clinic's patients (copied from the block below). Clear A${blk.first_row}:L${blk.first_row + 12} in the sheet, then WorkDash fills it in.`;
      setSyncLine(msg, "warn");
      if (loud) toast(msg, "warn", 12000);
      return;
    }
    const vs = todays(), snap = new Map(vs.map(v => [v.id, logObj(v)]));
    const clears = sync.clears.filter(c => c.date === dateIso);
    const p = WD.planDaySync(vs, blk.values, clears);
    sync.clears = sync.clears.filter(c => c.date !== dateIso);

    // 1. the sheet
    let res = { written: [], conflicts: [], cells: 0 };
    if (p.push.length) {
      try { res = await api("log_put", { date_iso: dateIso, writes: p.push.map(w => ({ seq: w.seq, expect: w.expect, values: w.values })) }); }
      catch (e) { if (e.message === "no_block") { setSyncLine(`The block dated ${esc(day)} just moved or was removed in OPD Patients - syncing again.`, "warn"); sync.again = true; return; } throw e; }
    }
    const written = new Set(res.written || []);

    // 2. WorkDash (never undoing typing that happened while this sync was running)
    const toSave = new Set(), find = id => state.visits.find(x => x.id === id);
    for (const l of p.local) {
      const v = find(l.id); if (!v) continue;
      const before = snap.get(v.id) || {};
      for (const [f, val] of Object.entries(l.fields)) if (WD.clean(v[f]) === before[f]) v[f] = val;
      v.seq = l.seq;
      if (l.sig) v.log_sig = l.sig;
      toSave.add(v);
    }
    for (const w of p.push) {
      if (!w.id || !written.has(w.seq)) continue;
      const v = find(w.id); if (!v) continue;
      v.log_sig = w.sig; v.seq = String(w.seq); toSave.add(v);
    }
    for (const a of p.add) {
      const v = { id: crypto.randomUUID ? crypto.randomUUID() : `v${Date.now()}${Math.random()}`, visit_date: dateIso,
        seq: a.seq, hospital_no: guessHno(a.fields.name), ...a.fields, decked: "", log_sig: a.sig };
      state.visits.push(v); toSave.add(v);
    }
    const dropIds = new Set(p.drop.map(v => v.id));
    if (dropIds.size) {
      state.visits = state.visits.filter(v => !dropIds.has(v.id));
      dropIds.forEach(forgetVisit);
      if (dropIds.has(state.sel)) { state.sel = null; state.plan = null; }
    }
    if (toSave.size) {
      const sent = [...toSave].map(v => { keepVisit(v); return pick(v, VISIT_FIELDS); });
      try { await api("wd_save", { visits: sent }); sent.forEach(visitSaved); }
      catch (e) { toSave.forEach(v => saveVisit(v)); throw e; }
    }
    for (const id of dropIds) await api("wd_delete", { id });

    // 3. tell
    const nWritten = p.push.filter(w => !w.clear && written.has(w.seq)).length, nCleared = p.push.filter(w => w.clear && written.has(w.seq)).length;
    const nIn = p.add.length + p.local.filter(l => Object.keys(l.fields).length).length;
    const bits = [];
    if (nWritten) bits.push(`${nWritten} row(s) written to the sheet`);
    if (nCleared) bits.push(`${nCleared} row(s) emptied in the sheet`);
    if (nIn) bits.push(`${nIn} change(s) brought in from the sheet`);
    if (p.drop.length) bits.push(`${p.drop.length} removed here (emptied in the sheet)`);
    const warn = [];
    if ((res.conflicts || []).length) warn.push(`${res.conflicts.length} row(s) changed in the sheet at the same moment - syncing again`);
    if (p.overflow.length) warn.push(`no empty row left for ${p.overflow.map(v => esc(v.name)).join(", ")} - add rows to the block or remove someone`);
    if (p.conflicts.length) warn.push(`${p.conflicts.map(v => esc(v.name)).join(", ")}: the same cell was edited in both places - kept WorkDash's`);
    const only = p.localOnly.length ? ` · ${p.localOnly.length} only in WorkDash (–)` : "";
    setSyncLine(`↔ Linked to OPD Patients rows ${rows} (${esc(blk.date_display || day)}) · synced ${new Date().toLocaleTimeString()}${only}` +
      (warn.length ? `<br>⚠ ${warn.join("<br>⚠ ")}` : ""), warn.length ? "warn" : "ok");
    if (loud || nCleared || p.add.length || p.drop.length || warn.length)          // routine writes show only in the line
      toast(bits.length || warn.length ? [...bits, ...warn].join(" · ").replace(/<[^>]+>/g, "") : "Already the same as the Google Sheet.", warn.length ? "warn" : "ok", 8000);
    if ((res.conflicts || []).length) sync.again = true;
    if (toSave.size || dropIds.size) { if (editingLog()) sync.renderLater = true; else renderAll(); }
  } catch (e) {
    setSyncLine(`Not synced with the Google Sheet: ${esc(e.message)}`, "bad");
    if (loud) toast(`Not synced: ${e.message}`, "bad", 9000);
  } finally {
    sync.busy = false; sync.last = Date.now();
    if (sync.again) { const l = sync.loud; sync.again = false; sync.loud = false; setTimeout(() => syncDay(l), 400); }
  }
}

// ------------------------------------------------------------------ settings / setup
function showSetup() {
  openDialog(`<h3>Connect WorkDash</h3>
    <div>WorkDash keeps your patients in your Google Sheet, through the <b>OPD Schedule Web App</b>.</div>
    <div class="hint"><b>Easiest:</b> open your private setup link in this browser - it fills in everything below. Otherwise enter the address once on this computer.</div>
    <label class="f">Web app URL (ends in /exec)<input type="url" id="c-url" value="${esc(S.url)}" placeholder="https://script.google.com/macros/s/…/exec"></label>
    <div class="hint">Already use WorkDash on another computer? Don't set it up again. Use the same setup link here.</div>
    <div class="hint">It is saved only in this browser. On a shared computer, use "Forget this computer" in Settings when you're done.</div>
    <div class="hint">A new doctor with no Google script yet? <a href="setup.html">Set up your own WorkDash</a> - about 10 minutes, once.</div>
    <div class="actions"><button id="c-demo">Try the demo (made-up patients)</button><button class="primary" id="c-go">Connect</button></div>`, d => {
    d.onclick = async ev => {
      if (ev.target.id === "c-demo") { S.demo = true; saveSettings(); closeDialog(); loadAll(); }
      if (ev.target.id === "c-go") {
        const url = $("#c-url", d).value.trim();
        if (!/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(url)) { toast("That URL doesn't look like an Apps Script Web app URL.", "warn"); return; }
        S.url = url; S.demo = false;
        saveSettings(); closeDialog(); loadAll();
      }
    };
  });
}

function openSettings() {
  const num = (k, label) => `<label class="f">${label}<input type="number" data-s="${k}" value="${esc(S[k])}"></label>`;
  const txt = (k, label) => `<label class="f">${label}<input type="text" data-s="${k}" value="${esc(S[k])}"></label>`;
  openDialog(`<h3>Settings</h3>
    <div class="box"><h4>Connection</h4>
      <label class="f">Web app URL<input type="url" data-s="url" value="${esc(S.url)}"></label>
      <label><input type="checkbox" data-s="demo" ${S.demo ? "checked" : ""}> Demo mode (made-up patients, nothing is sent to Google)</label>
      <div class="actions"><a href="setup.html" target="_blank" rel="noopener">Set up / update the Google script</a><span class="grow"></span><button id="st-test">Test connection</button></div>
      <div id="st-test-out"></div>
    </div>
    <div class="box"><h4>Logsheet defaults</h4><div class="grid2">
      ${txt("resident", "Resident")}${txt("consultant", "Consultant")}${txt("disposition", "Disposition")}${txt("followup", "Default follow-up")}</div></div>
    <div class="box"><h4>Follow-up decking</h4><div class="grid2">
      <label class="f">Clinic day<select data-s="clinic_day">${WD.DOW.map((n, i) => `<option value="${i}" ${i === +S.clinic_day ? "selected" : ""}>${n}</option>`).join("")}</select></label><span></span>
      ${num("prefer_below", "Deck when fewer than")}${num("hard_cap", "Never more than")}</div>
      <label><input type="checkbox" data-s="notes_block_date" ${S.notes_block_date ? "checked" : ""}> A note in row 2 (holiday/event) blocks that clinic day</label>
      <label class="f">Extra dates to skip (yyyy-mm-dd, comma separated)<input type="text" data-s="extra_holidays" value="${esc((S.extra_holidays || []).join(", "))}"></label></div>
    <div class="box"><h4>Printed forms</h4><div class="grid2">
      ${txt("prescriber", "Prescriber (as printed)")}${txt("license_no", "License No.")}${txt("s2_no", "S2 No.")}${txt("ptr_no", "PTR No.")}
      ${txt("s2_issued", "S2 date issued")}${txt("s2_validity", "S2 validity date")}${txt("prescriber_address", "Prescriber address")}${txt("classification", "Classification")}</div></div>
    <div class="actions"><button id="st-forget" class="link danger">Forget this computer</button><span class="grow"></span>
      <button data-close>Cancel</button><button class="primary" id="st-save">Save</button></div>`, d => {
    d.onclick = ev => {
      const t = ev.target;
      if (t.hasAttribute("data-close")) closeDialog();
      if (t.id === "st-test") {
        const url = $("[data-s=url]", d).value.trim();
        t.disabled = true;
        connectionTest(url, $("#st-test-out", d)).finally(() => { t.disabled = false; });
      }
      if (t.id === "st-forget") {
        const n = unsentCount();
        if (!confirm(`${n ? `⚠ ${n} change(s) are not saved to the Google Sheet yet and will be LOST.\n\n` : ""}Remove the Web app URL, settings and anything typed but not saved from this browser? Patient data in the Google Sheet is not touched.`)) return;
        try { localStorage.removeItem(LS_KEY); sessionStorage.removeItem(PLACE_KEY); } catch { /* ignore */ }
        keep.clearAll(); forgetting = true;
        location.reload();
      }
      if (t.id === "st-save") {
        for (const el of $$("[data-s]", d)) {
          const k = el.dataset.s;
          if (el.type === "checkbox") S[k] = el.checked;
          else if (el.type === "number") S[k] = +el.value || WD.DEFAULTS[k];
          else if (k === "extra_holidays") S[k] = el.value.split(",").map(x => x.trim()).filter(Boolean);
          else S[k] = el.value.trim();
        }
        S.clinic_day = +S.clinic_day; WD.setClinicDay(S.clinic_day);
        saveSettings(); closeDialog(); toast("Saved.", "ok"); loadAll();
      }
    };
  });
}

/** Settings → Test connection: checks, one by one, what this computer can reach, so a screenshot
    of the result says where the connection breaks (network block vs. browser vs. address). */
async function connectionTest(url, out) {
  const rows = [];
  const show = () => {
    out.innerHTML = `<ul class="conn-test">${rows.map(r =>
      `<li><b>${r.ok === null ? "…" : r.ok ? "✓" : "✗"}</b> ${esc(r.label)}${r.note ? ` <span class="hint">${esc(r.note)}</span>` : ""}</li>`).join("")}</ul>`;
  };
  const step = async (label, fn) => {
    const row = { label, ok: null, note: "" }; rows.push(row); show();
    const t0 = performance.now();
    try { row.note = (await fn()) || ""; row.ok = true; } catch (e) { row.ok = false; row.note = e && e.message || String(e); }
    row.note = `${row.note} (${((performance.now() - t0) / 1000).toFixed(1)} s)`.trim();
    show(); return row.ok;
  };
  const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("no answer")), ms))]);
  const reach = u => withTimeout(fetch(u, { mode: "no-cors", cache: "no-store" }), 20000).then(() => "reachable", e => { throw new Error(e.message === "no answer" ? "no answer" : "blocked"); });

  rows.push({ label: `Browser: ${navigator.userAgent.match(/(Edg|Chrome|Firefox|Version)\/[\d.]+/g)?.join(" ") || navigator.userAgent.slice(0, 60)}`, ok: navigator.onLine, note: navigator.onLine ? "online" : "offline" });
  const goodUrl = /^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(url);
  rows.push({ label: "Web app address in Settings", ok: goodUrl, note: goodUrl ? `ends …${url.slice(-12, -5)}` : "missing or wrong - open the setup link in this browser" });
  show();
  if (!goodUrl) return;
  const g = await step("Google (www.google.com)", () => reach("https://www.google.com/generate_204"));
  const sg = await step("Google Apps Script (script.google.com)", () => reach("https://script.google.com/favicon.ico"));
  const su = await step("Google script replies (script.googleusercontent.com)", () => reach("https://script.googleusercontent.com/favicon.ico"));
  const saved = S.url; S.url = url;
  const body = JSON.stringify({ action: "schedule" });
  let p, s;
  try {
    p = await step("Normal route (POST)", async () => { const js = await withTimeout(viaFetch(body), 60000); if (!js.ok) throw new Error(js.error || "Google said no"); return `answered, schedule tab: ${js.tab}`; });
    s = await step("Backup route (script tag)", async () => { const js = await withTimeout(viaScriptTag(body), 60000); if (!js.ok) throw new Error(js.error || "Google said no"); return "answered"; });
  } finally { S.url = saved; }
  let verdict;
  if (p || s) verdict = "WorkDash can reach your Google Sheet from this computer. Press ⟳ to load.";
  else if (!g) verdict = "This computer can't reach Google at all - check the internet connection.";
  else if (!sg || !su) verdict = "This network (or a browser extension) blocks Google Apps Script. Try another network, such as your phone's hotspot, or ask IT to allow script.google.com and script.googleusercontent.com.";
  else verdict = "Google is reachable but the Web app didn't answer - the address in Settings may be wrong. Open your setup link in this browser again.";
  out.insertAdjacentHTML("beforeend", `<div class="hint"><b>${esc(verdict)}</b></div>`);
}

const PRESCRIBER_KEYS = ["prescriber", "license_no", "s2_no", "s2_issued", "s2_validity", "ptr_no", "prescriber_address"];

/** One-time setup link: …/workdash/#setup=<base64 of {"url":…,"forms":{prescriber details}}>.
    The part after # never leaves the browser. */
function readSetupLink() {
  const m = /setup=([A-Za-z0-9_\-+/=]+)/.exec(location.hash);
  if (!m) return;
  try {
    const js = JSON.parse(decodeURIComponent(escape(atob(m[1].replace(/-/g, "+").replace(/_/g, "/")))));
    if (js.url) {
      S.url = js.url; S.demo = false;
      for (const k of PRESCRIBER_KEYS) if (typeof js.forms?.[k] === "string" && js.forms[k]) S[k] = js.forms[k];
      for (const k of ["resident", "consultant"]) if (typeof js.me?.[k] === "string") S[k] = js.me[k];       // from setup.html
      if (Number.isInteger(js.me?.clinic_day)) { S.clinic_day = js.me.clinic_day; WD.setClinicDay(S.clinic_day); }
      saveSettings(); toast("This computer is now connected to your Google Sheet.", "ok");
    }
  } catch { toast("That setup link is incomplete.", "bad"); }
  history.replaceState(null, "", location.pathname + location.search);
}

// ------------------------------------------------------------------ events
function wire() {
  const dateIn = $("#clinic-date");
  dateIn.value = WD.iso(state.date);
  dateIn.onchange = () => {
    const d = WD.fromIso(dateIn.value);
    if (!d) return;
    state.date = d; state.sel = null; state.plan = null; state.justDecked = null;
    setSyncLine("Checking the Google Sheet…");
    renderAll(true);
    syncDay();
  };
  const themeBtn = $("#btn-theme");   // may be missing for a moment if the browser still has the old page cached
  if (themeBtn) themeBtn.onclick = () => setTheme({ auto: "dark", dark: "light", light: "auto" }[currentTheme()]);
  setTheme(currentTheme());
  $("#btn-reload").onclick = () => loadAll();
  $("#btn-settings").onclick = openSettings;
  $("#btn-add").onclick = () => { const t = $("#paste").value; if (t.trim()) { addFromBlock(t); $("#paste").value = ""; keep.del("paste"); } };
  $("#paste").addEventListener("input", ev => ev.target.value ? keep.set("paste", ev.target.value) : keep.del("paste"));
  window.addEventListener("online", () => { retryNow(); if (!onServer.size && !state.loading && connected() && !dlg.open) loadAll(); });
  window.addEventListener("pagehide", savePlace);
  $("#btn-copy").onclick = () => { const vs = todays(); vs.length ? copyText(WD.logsheetTsv(vs), `Copied ${vs.length} rows. In OPD Patients click the NAME cell (column B) of the first empty row and paste.`) : toast("No patients on this logsheet yet.", "warn"); };
  $("#btn-sync").onclick = () => syncDay(true);
  $("#btn-print").onclick = openPrint;
  $("#btn-printall").onclick = openPrintAll;
  $("#btn-census").onclick = printCensus;
  $("#btn-review").onclick = () => openPanel(state.panel && state.panel.list ? null : { list: true });
  $("#sync-line").onclick = ev => { if (ev.target.id === "btn-newblock") { ev.target.disabled = true; addBlock(); } };
  const panel = $("#panel");
  panel.addEventListener("click", ev => {
    const t = ev.target.closest("button"), p = state.panel;
    if (!t || !p) return;
    if (t.hasAttribute("data-close-panel")) openPanel(null);
    else if (t.id === "panel-flag") toggleFlag(p.hno, p.name);
    else if (t.dataset.openNote) { const n = state.notes.find(x => x.id === t.dataset.openNote); if (n) openPanel({ hno: n.hospital_no, name: n.name, age_sex: "" }); }
    else if (t.dataset.unflag) { const n = state.notes.find(x => x.id === t.dataset.unflag); if (n) toggleFlag(n.hospital_no, n.name); }
  });
  panel.addEventListener("input", ev => {
    const f = ev.target.dataset.note, p = state.panel;
    if (f && p) queueNote(ensureNote(p.hno, p.name), { [f]: ev.target.value });
  });
  setInterval(tickTimers, 1000);
  window.addEventListener("beforeunload", ev => { if (unsentCount()) ev.preventDefault(); });
  $("#btn-remove").onclick = removeSelected;
  $("#btn-rawdata").onclick = () => {
    const v = selected();
    const p = v && ((v.hospital_no && state.patients.get(v.hospital_no)) || matchByName(v));
    if (!p) { toast(v ? "This patient isn't in Patient Records yet - paste their WebHOMIS block once (Ctrl+V)." : "Click a row first.", "warn"); return; }
    copyText(WD.rawdataBlock(p), "Copied. In the Google Sheet click RawData!A5 and paste - the Rx, Lab and Med Cert tabs fill in.");
  };
  $("#btn-plan").onclick = plan;
  $("#plan").onclick = ev => { const d = ev.target.closest("[data-deck]"); if (d) deck(d.dataset.deck); };

  let searchTimer;
  $("#search").oninput = ev => { clearTimeout(searchTimer); searchTimer = setTimeout(() => search(ev.target.value), 200); };
  $("#search-results").onclick = ev => {
    const t = ev.target;
    if (t.dataset.addKey) { const p = state.patients.get(t.dataset.addKey); const v = p && addVisitFor(p); if (v) saveVisit(v, true); $("#search").value = ""; search(""); }
    if (t.dataset.addName) { const [last, first] = t.dataset.addName.split(",").map(s => s.trim()); const v = addVisitFor({ last, first, hospital_no: "" }); if (v) saveVisit(v, true); $("#search").value = ""; search(""); }
    if (t.dataset.rawKey) { const p = state.patients.get(t.dataset.rawKey); if (p) copyText(WD.rawdataBlock(p), "Copied. In the Google Sheet click RawData!A5 and paste."); }
  };

  const tbody = $("#log tbody");
  tbody.addEventListener("focusin", ev => selectRow(ev.target.closest("tr")));
  tbody.addEventListener("focusout", () => setTimeout(() => { if (sync.renderLater && !editingLog()) { sync.renderLater = false; renderAll(); } }, 0));
  tbody.addEventListener("click", ev => {
    const tr = ev.target.closest("tr"), b = ev.target.closest("button"), v = tr && state.visits.find(x => x.id === tr.dataset.id);
    selectRow(tr);
    if (!b || !v) return;
    if (b.hasAttribute("data-timer")) toggleTimer(v);
    else if (b.hasAttribute("data-timer-edit")) editTimer(v);
    else if (b.hasAttribute("data-flag")) toggleFlag(hnoOf(v), v.name);
    else if (b.hasAttribute("data-notes")) openPanel(panelFor(v));
  });
  tbody.addEventListener("keydown", ev => {          // Enter moves down a row, like the sheet (no line breaks in cells)
    const t = ev.target;
    if (ev.key !== "Enter" || ev.shiftKey || ev.altKey || !t.dataset.f) return;
    ev.preventDefault();
    const next = t.closest("tr").nextElementSibling;
    const cell = next && next.querySelector(`[data-f="${t.dataset.f}"]`);
    if (cell) cell.focus(); else t.blur();
  });
  tbody.addEventListener("input", ev => {
    const t = ev.target, tr = t.closest("tr"), v = tr && state.visits.find(x => x.id === tr.dataset.id);
    if (!v || !t.dataset.f) return;
    v[t.dataset.f] = t.value;
    if (t.tagName === "TEXTAREA") autoGrow(t);
    if (t.dataset.f === "followup") loadFollowupInputs();
    if (t.dataset.f === "nor") tickTimers();
    saveVisit(v);
  });

  // Ctrl+V anywhere (outside a text box) adds the patient
  document.addEventListener("paste", ev => {
    const t = ev.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA") && t.id !== "paste") return;
    const text = ev.clipboardData && ev.clipboardData.getData("text");
    if (text && WD.looksLikePatientBlock(text)) { ev.preventDefault(); addFromBlock(text); if (t && t.id === "paste") { t.value = ""; keep.del("paste"); } }
  });
  dlg.addEventListener("close", () => { dlg.innerHTML = ""; });

  // re-fit row heights when the window changes size; keep the table header just under the top bar
  const fitTop = () => document.documentElement.style.setProperty("--top-h", `${$(".top").offsetHeight}px`);
  let fitTimer;
  const refit = () => { clearTimeout(fitTimer); fitTimer = setTimeout(() => { fitTop(); fitCols(); growAll(); }, 80); };
  window.addEventListener("resize", refit);
  if (window.ResizeObserver) {                        // also catches zoom and scrollbars appearing
    let lastW = 0;
    new ResizeObserver(([e]) => { const w = Math.round(e.contentRect.width); if (w !== lastW) { lastW = w; refit(); } }).observe($(".card-log"));
  }
  fitTop();

  // pick up what was typed in the Google Sheet: on coming back to this tab, and every 2 minutes
  window.addEventListener("focus", () => { if (Date.now() - sync.last > 10000) syncDay(); });
  setInterval(() => {
    if (document.visibilityState === "visible" && !dlg.open && !editingLog() && Date.now() - sync.last > 115000) syncDay();
  }, 30000);
}

function selectRow(tr) {
  if (!tr || tr.dataset.id === state.sel) return;
  state.sel = tr.dataset.id; state.plan = null;
  $$("#log tr.sel").forEach(r => r.classList.remove("sel"));
  tr.classList.add("sel");
  loadFollowupInputs(); renderPlan(); renderHistory();
  const v = selected();
  if (v && state.panel && !state.panel.list) openPanel(panelFor(v));       // the open panel follows the row you click
}

// ------------------------------------------------------------------ start
/* Reload and Back return to the same clinic date, row and notes (this tab only, same day). */
const PLACE_KEY = "workdash.place";
let forgetting = false;
function savePlace() {
  if (forgetting) return;
  try { sessionStorage.setItem(PLACE_KEY, JSON.stringify({ day: WD.iso(WD.today()), scope: scope(), date: WD.iso(state.date), sel: state.sel, panel: state.panel })); } catch { /* ignore */ }
}
function readPlace() {
  let p; try { p = JSON.parse(sessionStorage.getItem(PLACE_KEY)); } catch { /* ignore */ }
  if (!p || p.day !== WD.iso(WD.today()) || p.scope !== scope()) return;
  state.date = WD.fromIso(p.date) || state.date; state.sel = p.sel; state.panel = p.panel;
}
readSetupLink();
readPlace();
wire();
dropOldPrints();
$("#paste").value = keep.get("paste") || "";
renderAll(true);
loadAll();
