/**
 * WorkDash.gs - the ONE Google script WorkDash needs (joeybacus.github.io/workdash).
 * It reads and writes your Google Sheet for the WorkDash page: the logsheet (OPD Patients),
 * the follow-up schedule, visits and timers, Patient Records and Patient Notes.
 *
 * NEW DOCTOR - follow the steps at joeybacus.github.io/workdash/setup.html :
 *   1. Make a blank Google Sheet. Answer the questions on setup.html (clinic day, and the link and
 *      tab of your follow-up schedule if you have one). It fills in YOUR SETTINGS below for you.
 *   2. In the sheet: Extensions > Apps Script. Paste the whole script, Save.
 *   3. Choose "setUp" beside Run, press Run, and allow access. It makes every tab you need.
 *   4. Deploy > New deployment > Web app. Execute as: Me. Who has access: Anyone. Deploy.
 *   5. Paste the Web app URL (ends in /exec) into setup.html to connect your browser.
 *
 * UPDATING: paste the new file over the old one but keep YOUR SETTINGS, Save, then
 *   Deploy > Manage deployments > pencil > Version: New version > Deploy. The URL stays the same.
 *
 * PRIVACY: there is no password. Anyone who has the Web app URL can read and change the patient
 * data, so keep it private. The sheet itself can (and should) stay Restricted.
 */

// ==== YOUR SETTINGS ==============================================================
const CLINIC_DAY = "Tuesday";                 // used once, by setUp, to write the schedule's dates
const SCHEDULE_ID = "";                      // the follow-up schedule's file; "" = this same Google Sheet
const TAB = "Follow-up Schedule";         // the schedule's tab
const OPD_ID = "";                           // the logsheet's file; "" = this same Google Sheet
const ADD_BLOCKS = true;                      // true: WorkDash may add a new clinic day's block by itself when you click "Add it for me"
// ==== END OF YOUR SETTINGS - nothing to change below ==============================

const READ_ROWS = 37;          // row 1 dates, row 2 notes, rows 3-37 names (same as the old script)
const PLACE_FIRST_ROW = 5;     // new names may only be written into rows 5-12
const PLACE_LAST_ROW = 12;

// OPD logsheet ("Sync to Sheet" in opd_clinic.py)
const OPD_TAB = "OPD Patients";
const LOG_DATE_CELL = "C37";   // DATE of the newest logsheet block
const LOG_FIRST_ROW = 39;      // first patient row of that block
const LOG_READ_ROWS = 30;      // rows read below it (the app only writes into the numbered rows)
const LOG_COLS = 12;           // A (#) .. L (follow-up)
// Two-way sync (WorkDash): every clinic is an 18-row block - title rows, then A="DATE" with the
// date in C, then the header row (A="NAME"), then numbered patient rows 1-12. New blocks are
// added on top, so blocks are found by their DATE row, never by a fixed row number.
const LOG_PATIENT_ROWS = 12;   // numbered rows 1-12 under the header row
const LOG_BLOCK_STRIDE = 18;   // the next (older) block starts 18 rows further down
const LOG_SCAN_MAX = 4000;     // rows scanned for DATE rows

// WorkDash (the online app at joeybacus.github.io/workdash) keeps its data in two tabs of
// the OPD workbook. They are created the first time WorkDash is used.
const WD_VISITS = "WorkDash Visits";
// Patient Records: one row per patient with the WebHOMIS details the printed forms need. It used to
// be called "WorkDash Patients" - that tab is renamed in place (nothing copied, nothing lost). WorkDash
// adds and updates rows here but never deletes one; details can also be typed in by hand.
const WD_PATIENTS = "Patient Records";
const WD_PATIENTS_OLD = "WorkDash Patients";
const PATIENT_HEADS = ["Hospital No.", "Last Name", "First Name", "Middle Name", "Sex", "Birthdate", "Age", "Religion",
                       "Address", "Logged in WebHOMIS", "Room/Section", "Admitting Dx", "Diagnosis", "Last updated"];
const VISIT_COLS = ["id", "visit_date", "seq", "hospital_no", "name", "age_sex", "cc", "dx", "other", "nor",
                    "ref_dept", "resident", "consultant", "dispo", "followup", "decked", "updated", "log_sig",
                    "timer_start", "timer_secs"];       // how long the patient was seen
const PATIENT_COLS = ["hospital_no", "last", "first", "middle", "sex", "birthdate", "age", "religion", "address",
                      "logged", "room", "adm_dx", "dx", "updated"];

// Patient Notes: one row per patient - history, PE, medications, plans and the "review later" flag
const WD_NOTES = "Patient Notes";
const NOTE_COLS = ["id", "hospital_no", "name", "flag", "flagged_at", "history", "pe", "meds", "plans", "updated"];
const NOTE_HEADS = ["id", "Hospital No.", "Name", "For review (1 = yes)", "Flagged on", "Previous history", "PE", "Medications", "Future plans", "Last updated"];

// id: "" = the sheet this script is in; otherwise the other file's ID or its whole link
function book_(id) {
  if (!id) return SpreadsheetApp.getActiveSpreadsheet();
  const m = /\/d\/([\w-]+)/.exec(id);
  return SpreadsheetApp.openById(m ? m[1] : id);
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function sheet_() {
  const sh = book_(SCHEDULE_ID).getSheetByName(TAB);
  if (!sh) throw new Error('Tab "' + TAB + '" not found');
  return sh;
}

// GET  -> quick connection test.
// GET ?p=<same JSON as a POST body>&callback=<fn>  -> the same answer as the POST, wrapped as
// <fn>(...) so WorkDash can load it with a <script> tag when a browser drops the POST reply.
function doGet(e) {
  const p = e && e.parameter && e.parameter.p;
  if (p) {
    let body;
    try { body = JSON.parse(p); } catch (err) { body = null; }
    const out = body ? handle_(body) : { ok: false, error: "bad request" };
    const cb = String(e.parameter.callback || "");
    if (/^[A-Za-z_$][\w$]*$/.test(cb)) {
      return ContentService.createTextOutput(cb + "(" + JSON.stringify(out) + ")")
        .setMimeType(ContentService.MimeType.JAVASCRIPT);
    }
    return json_(out);
  }
  const sh = sheet_();
  return json_({ ok: true, tab: TAB, columns: sh.getLastColumn() });
}

// POST {action: "schedule"}                         -> {ok, tab, values: [[...], ...]}
// POST {action: "deck", col, row, name, header}     -> {ok, cell}
// POST {action: "logsheet_read"}                    -> {ok, date_iso, date_display, first_row, values}
// POST {action: "logsheet_write", date_iso, writes: [{row, expect, values}]} -> {ok, written, conflicts}
// POST {action: "log_get", date_iso}                -> {ok, found, first_row, values, copied, latest_iso}
// POST {action: "log_put", date_iso, writes: [{seq, expect, values}]} -> {ok, written, conflicts, cells}
// POST {action: "log_new", date_iso}                -> {ok, first_row}   (only when ADD_BLOCKS is true)
// POST {action: "wd_bootstrap"}                     -> {ok, visits, patients, notes}
// POST {action: "note_save", note: {id, hospital_no, name, ...only the changed fields}} -> {ok}
// POST {action: "wd_save", visit?, visits?, patient?} -> {ok}
// POST {action: "wd_delete", id}                    -> {ok}
// POST {action: "wd_import", visits, patients}      -> {ok, added_visits, added_patients}
function doPost(e) {
  let body;
  try { body = JSON.parse(e.postData.contents); } catch (err) { return json_({ ok: false, error: "bad request" }); }
  return json_(handle_(body));
}

function handle_(body) {
  try {
    if (body.action === "logsheet_read") return logRead_();
    if (body.action === "logsheet_write") return logWrite_(body);
    if (body.action === "log_get") return logGet_(body);
    if (body.action === "log_put") return logPut_(body);
    if (body.action === "log_new") return logNew_(body);
    if (body.action === "note_save") return noteSave_(body);
    if (body.action === "wd_bootstrap") return wdBootstrap_();
    if (body.action === "wd_save") return wdSave_(body);
    if (body.action === "wd_delete") return wdDelete_(body);
    if (body.action === "wd_import") return wdImport_(body);
    const sh = sheet_();
    if (body.action === "schedule") {
      const values = sh.getRange(1, 1, READ_ROWS, sh.getLastColumn()).getDisplayValues();
      return { ok: true, tab: TAB, file: sh.getParent().getName(), values: values };
    }
    if (body.action === "deck") return deck_(sh, body);
    return { ok: false, error: "unknown action" };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  }
}

function deck_(sh, body) {
  const col = Number(body.col), row = Number(body.row);
  let name = String(body.name || "").trim();
  if (!name) return { ok: false, error: "no name" };
  if (!(col >= 2 && col <= sh.getLastColumn())) return { ok: false, error: "bad column" };
  if (!(row >= PLACE_FIRST_ROW && row <= PLACE_LAST_ROW)) return { ok: false, error: "row outside " + PLACE_FIRST_ROW + "-" + PLACE_LAST_ROW };
  if (/^[=+\-@]/.test(name)) name = "'" + name;   // never write a formula

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const header = sh.getRange(1, col).getDisplayValue().trim();
    if (header !== String(body.header || "").trim()) {
      return { ok: false, error: "the date in that column is now '" + header + "', reload the schedule" };
    }
    const cell = sh.getRange(row, col);
    if (cell.getDisplayValue().trim() !== "") {
      return { ok: false, error: "that cell was just filled (" + cell.getDisplayValue() + "), reload the schedule" };
    }
    cell.setValue(name);
    SpreadsheetApp.flush();
    return { ok: true, cell: cell.getA1Notation(), header: header };
  } finally {
    lock.releaseLock();
  }
}

// ---- OPD logsheet -------------------------------------------------------------
function opdSheet_() {
  const sh = book_(OPD_ID).getSheetByName(OPD_TAB);
  if (!sh) throw new Error('Tab "' + OPD_TAB + '" not found');
  return sh;
}

function logDate_(sh) {
  const cell = sh.getRange(LOG_DATE_CELL);
  const v = cell.getValue();
  const tz = sh.getParent().getSpreadsheetTimeZone();
  return { iso: (v instanceof Date) ? Utilities.formatDate(v, tz, "yyyy-MM-dd") : cellIso_(v, cell.getDisplayValue(), tz), display: cell.getDisplayValue() };
}

function logRead_() {
  const sh = opdSheet_();
  const d = logDate_(sh);
  return { ok: true, tab: OPD_TAB, date_cell: LOG_DATE_CELL, date_iso: d.iso, date_display: d.display,
           first_row: LOG_FIRST_ROW, values: sh.getRange(LOG_FIRST_ROW, 1, LOG_READ_ROWS, LOG_COLS).getDisplayValues() };
}

// Writes only when C37 still holds the same date, and only into rows whose name cell
// still holds what the app saw (empty for a new patient) - nothing else is touched.
function logWrite_(body) {
  const sh = opdSheet_();
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const d = logDate_(sh);
    const same = body.date_iso ? d.iso === body.date_iso
                               : (!!body.date_display && d.display === body.date_display);
    if (!same) {
      return { ok: false, error: "date_mismatch", date_iso: d.iso, date_display: d.display };
    }
    const written = [], conflicts = [];
    (body.writes || []).forEach(function (w) {
      const row = Number(w.row);
      if (!(row >= LOG_FIRST_ROW && row < LOG_FIRST_ROW + LOG_READ_ROWS)) { conflicts.push({ row: row, now: "row out of range" }); return; }
      const now = String(sh.getRange(row, 2).getDisplayValue()).trim();
      if (now !== String(w.expect || "").trim()) { conflicts.push({ row: row, now: now }); return; }
      const vals = (w.values || []).slice(0, LOG_COLS).map(function (x) {
        if (typeof x === "number") return x;
        x = String(x === null || x === undefined ? "" : x);
        return /^[=+\-@]/.test(x) ? "'" + x : x;          // never write a formula
      });
      while (vals.length < LOG_COLS) vals.push("");
      sh.getRange(row, 1, 1, LOG_COLS).setValues([vals]);
      written.push(row);
    });
    SpreadsheetApp.flush();
    return { ok: true, written: written, conflicts: conflicts, date_display: d.display };
  } finally {
    lock.releaseLock();
  }
}

// ---- two-way sync: any clinic's block, found by its date --------------------------
function cellIso_(v, display, tz) {
  if (v instanceof Date) return Utilities.formatDate(v, tz, "yyyy-MM-dd");
  const t = String(display || v || "").trim();
  if (!t) return "";
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(t);
  if (m) return m[1] + "-" + ("0" + m[2]).slice(-2) + "-" + ("0" + m[3]).slice(-2);
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(t);                     // 11/10/2026
  if (m) return m[3] + "-" + ("0" + m[1]).slice(-2) + "-" + ("0" + m[2]).slice(-2);
  const d = new Date(t.replace(/^[A-Za-z]+day,?\s*/i, ""));            // "Tuesday, November 10, 2026"
  if (isNaN(d.getTime())) return "";
  return d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2) + "-" + ("0" + d.getDate()).slice(-2);
}

// The topmost block whose DATE row holds dateIso, or null.
function logFindBlock_(sh, dateIso) {
  const last = Math.min(sh.getLastRow(), LOG_SCAN_MAX);
  if (!dateIso || last < 3) return null;
  const a = sh.getRange(1, 1, last, 1).getDisplayValues();
  const cr = sh.getRange(1, 3, last, 1);
  const c = cr.getValues(), cd = cr.getDisplayValues();
  const tz = sh.getParent().getSpreadsheetTimeZone();
  for (let i = 0; i + 1 < last; i++) {
    if (String(a[i][0]).trim().toUpperCase() !== "DATE") continue;
    if (String(a[i + 1][0]).toUpperCase().indexOf("NAME") < 0) continue;  // not a logsheet block
    if (cellIso_(c[i][0], cd[i][0], tz) === dateIso) return { date_row: i + 1, first_row: i + 3, date_display: cd[i][0] };
  }
  return null;
}

function logGet_(body) {
  const sh = opdSheet_();
  const latest = logDate_(sh);
  const b = logFindBlock_(sh, String(body.date_iso || ""));
  const out = { ok: true, tab: OPD_TAB, latest_iso: latest.iso, latest_display: latest.display };
  if (!b) { out.found = false; out.can_add = ADD_BLOCKS; return out; }
  const values = sh.getRange(b.first_row, 1, LOG_PATIENT_ROWS, LOG_COLS).getDisplayValues();
  // A block that was just copied from the one below (date changed, A39:L51 not cleared yet)
  // still holds the last clinic's patients - flag it so WorkDash waits instead of importing them.
  const names = values.map(function (r) { return String(r[1]).trim(); });
  let copied = false;
  if (names.some(function (n) { return n; }) && b.first_row + LOG_BLOCK_STRIDE + LOG_PATIENT_ROWS - 1 <= sh.getMaxRows()) {
    const below = sh.getRange(b.first_row + LOG_BLOCK_STRIDE, 2, LOG_PATIENT_ROWS, 1).getDisplayValues()
      .map(function (r) { return String(r[0]).trim(); });
    copied = names.join("\n") === below.join("\n");
  }
  out.found = true; out.date_row = b.date_row; out.first_row = b.first_row; out.date_display = b.date_display;
  out.values = values; out.copied = copied;
  return out;
}

// Writes rows of the block dated date_iso (found again under the lock, so added rows don't matter).
// A row is written only if its name cell still holds what WorkDash saw (expect), and only the
// cells whose shown value differs are touched - nothing else in the sheet changes.
function logPut_(body) {
  const sh = opdSheet_();
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const b = logFindBlock_(sh, String(body.date_iso || ""));
    if (!b) return { ok: false, error: "no_block" };
    const written = [], conflicts = [];
    let cells = 0;
    (body.writes || []).forEach(function (w) {
      const seq = Number(w.seq);
      if (!(seq >= 1 && seq <= LOG_PATIENT_ROWS)) { conflicts.push({ seq: seq, now: "row out of range" }); return; }
      const row = b.first_row + seq - 1;
      const range = sh.getRange(row, 1, 1, LOG_COLS);
      const now = range.getDisplayValues()[0];
      if (String(now[1]).trim() !== String(w.expect || "").trim()) { conflicts.push({ seq: seq, now: String(now[1]).trim() }); return; }
      const vals = (w.values || []).slice(0, LOG_COLS);
      while (vals.length < LOG_COLS) vals.push("");
      vals[0] = seq;
      for (let j = 0; j < LOG_COLS; j++) {
        let x = vals[j];
        x = (x === null || x === undefined) ? "" : x;
        if (String(x).trim() === String(now[j]).trim()) continue;
        if (typeof x !== "number") { x = String(x); if (/^[=+\-@]/.test(x)) x = "'" + x; }   // never write a formula
        sh.getRange(row, j + 1).setValue(x);
        cells++;
      }
      written.push(seq);
    });
    SpreadsheetApp.flush();
    return { ok: true, written: written, conflicts: conflicts, cells: cells, first_row: b.first_row };
  } finally {
    lock.releaseLock();
  }
}

// ---- WorkDash data -------------------------------------------------------------
// cols = the field names WorkDash uses; heads = what row 1 shows (same order - columns are read by position)
function wdTab_(ss, name, cols, heads, oldName) {
  heads = heads || cols;
  let sh = ss.getSheetByName(name);
  if (!sh && oldName && ss.getSheetByName(oldName)) {      // rename the old tab in place, data and all
    sh = ss.getSheetByName(oldName).setName(name);
    const opd = ss.getSheetByName(OPD_TAB);
    if (opd) { ss.setActiveSheet(sh); ss.moveActiveSheet(opd.getIndex() + 1); }   // right after OPD Patients
  }
  if (!sh) {
    const opd = oldName ? ss.getSheetByName(OPD_TAB) : null;
    sh = ss.insertSheet(name, opd ? opd.getIndex() : ss.getNumSheets());
    sh.getRange(1, 1, sh.getMaxRows(), cols.length).setNumberFormat("@");   // keep dates/numbers as typed
    sh.getRange(1, 1, 1, cols.length).setValues([heads]).setFontWeight("bold");
    sh.setFrozenRows(1);
  } else {
    // a newer WorkDash adds columns at the end, or new header names - write row 1 once
    const head = sh.getRange(1, 1, 1, cols.length).getDisplayValues()[0];
    if (head.join("\t") !== heads.join("\t")) {
      const add = cols.length - head.filter(function (h) { return h; }).length;
      if (add > 0) sh.getRange(1, cols.length - add + 1, sh.getMaxRows(), add).setNumberFormat("@");
      sh.getRange(1, 1, 1, cols.length).setValues([heads]).setFontWeight("bold");
      sh.setFrozenRows(1);
    }
  }
  return sh;
}

function wdSheets_() {
  const ss = book_(OPD_ID);
  return { v: wdTab_(ss, WD_VISITS, VISIT_COLS), p: wdTab_(ss, WD_PATIENTS, PATIENT_COLS, PATIENT_HEADS, WD_PATIENTS_OLD),
           n: wdTab_(ss, WD_NOTES, NOTE_COLS, NOTE_HEADS) };
}

function wdRows_(sh, cols) {
  const n = sh.getLastRow() - 1;
  if (n < 1) return [];
  return sh.getRange(2, 1, n, cols.length).getDisplayValues().map(function (r) {
    const o = {};
    cols.forEach(function (c, i) { o[c] = r[i]; });
    return o;
  });
}

function wdCell_(x) {
  x = String(x === null || x === undefined ? "" : x);
  return /^[=+\-@]/.test(x) ? "'" + x : x;          // never write a formula
}

// sameRow (optional): when no row has this key, a row it returns true for is updated instead of adding one
function wdUpsert_(sh, cols, key, obj, sameRow) {
  if (!obj || !String(obj[key] || "").trim()) throw new Error("missing " + key);
  const n = sh.getLastRow() - 1;
  const keys = n > 0 ? sh.getRange(2, cols.indexOf(key) + 1, n, 1).getDisplayValues().map(function (r) { return String(r[0]).trim(); }) : [];
  let i = keys.indexOf(String(obj[key]).trim());
  if (i < 0 && sameRow && n > 0) {
    const all = sh.getRange(2, 1, n, cols.length).getDisplayValues();
    for (let j = 0; j < n; j++) if (sameRow(all[j], obj)) { i = j; break; }
  }
  const row = i >= 0 ? i + 2 : sh.getLastRow() + 1;
  const values = cols.map(function (c) { return wdCell_(c === "updated" ? new Date().toISOString() : obj[c]); });
  sh.getRange(row, 1, 1, cols.length).setNumberFormat("@").setValues([values]);
  return row;
}

// A Patient Records row typed in by hand without a hospital no., for the same last name and first name
function handTypedSame_(r, p) {
  const up = function (x) { return String(x || "").trim().toUpperCase(); };
  const first = function (x) { return up(x).split(/[\s,.]+/)[0] || ""; };
  return !up(r[0]) && up(r[1]) && up(r[1]) === up(p.last) && first(r[2]) && first(r[2]) === first(p.first);
}

function wdBootstrap_() {
  const s = wdSheets_();
  return { ok: true, visits: wdRows_(s.v, VISIT_COLS), patients: wdRows_(s.p, PATIENT_COLS), notes: wdRows_(s.n, NOTE_COLS) };
}

function wdSave_(body) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const s = wdSheets_();
    if (body.patient) wdUpsert_(s.p, PATIENT_COLS, "hospital_no", body.patient, handTypedSame_);
    if (body.visit) wdUpsert_(s.v, VISIT_COLS, "id", body.visit);
    (body.visits || []).forEach(function (v) { wdUpsert_(s.v, VISIT_COLS, "id", v); });
    SpreadsheetApp.flush();
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

function wdDelete_(body) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = wdSheets_().v;
    const n = sh.getLastRow() - 1;
    if (n < 1 || !body.id) return { ok: true, deleted: 0 };
    const ids = sh.getRange(2, 1, n, 1).getDisplayValues().map(function (r) { return r[0]; });
    const i = ids.indexOf(String(body.id));
    if (i >= 0) sh.deleteRow(i + 2);
    return { ok: true, deleted: i >= 0 ? 1 : 0 };
  } finally {
    lock.releaseLock();
  }
}

// Saves only the fields that were sent, so edits from two computers don't undo each other.
function noteSave_(body) {
  const note = body.note || {}, id = String(note.id || "").trim();
  if (!id) return { ok: false, error: "missing id" };
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = wdSheets_().n, n = sh.getLastRow() - 1;
    const ids = n > 0 ? sh.getRange(2, 1, n, 1).getDisplayValues().map(function (r) { return String(r[0]).trim(); }) : [];
    const i = ids.indexOf(id), row = i >= 0 ? i + 2 : sh.getLastRow() + 1;
    const now = i >= 0 ? sh.getRange(row, 1, 1, NOTE_COLS.length).getDisplayValues()[0] : NOTE_COLS.map(function () { return ""; });
    const values = NOTE_COLS.map(function (c, j) {
      const x = c === "updated" ? new Date().toISOString() : (note[c] === undefined || note[c] === null) ? now[j] : String(note[c]).slice(0, 45000);
      return /^=/.test(x) ? "'" + x : x;                 // never write a formula
    });
    sh.getRange(row, 1, 1, NOTE_COLS.length).setNumberFormat("@").setValues([values]);
    SpreadsheetApp.flush();
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

// One-time copy of the Mac program's history. Skips rows that are already there.
function wdImport_(body) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const s = wdSheets_();
    function add(sh, cols, key, items) {
      const n = sh.getLastRow() - 1;
      const have = {};
      if (n > 0) sh.getRange(2, cols.indexOf(key) + 1, n, 1).getDisplayValues().forEach(function (r) { have[r[0]] = 1; });
      const rows = [];
      (items || []).forEach(function (o) {
        const k = String(o[key] || "");
        if (!k || have[k]) return;
        have[k] = 1;
        rows.push(cols.map(function (c) { return wdCell_(c === "updated" ? new Date().toISOString() : o[c]); }));
      });
      if (rows.length) {
        const r0 = sh.getLastRow() + 1;
        sh.getRange(r0, 1, rows.length, cols.length).setNumberFormat("@").setValues(rows);
      }
      return rows.length;
    }
    const av = add(s.v, VISIT_COLS, "id", body.visits);
    const ap = add(s.p, PATIENT_COLS, "hospital_no", body.patients);
    SpreadsheetApp.flush();
    return { ok: true, added_visits: av, added_patients: ap };
  } finally {
    lock.releaseLock();
  }
}

// ---- first-time setup for a new doctor --------------------------------------------
// Your own schedule (SCHEDULE_ID is filled in) is only checked, never created: a wrong link or tab name
// must stop here with a clear message, not end up as a blank schedule that looks like lost patients.
function checkSchedule_() {
  let book;
  try { book = book_(SCHEDULE_ID); } catch (err) {
    throw new Error("Can't open your follow-up schedule. Check its link, and that this Google account can edit it.");
  }
  const sh = book.getSheetByName(TAB);
  if (!sh) {
    throw new Error('There is no tab named "' + TAB + '" in "' + book.getName() + '". Its tabs are: ' +
      book.getSheets().map(function (s) { return s.getName(); }).join(" | ") + ". Copy the right name into TAB at the top.");
  }
  const width = sh.getLastColumn();
  const heads = width > 1 ? sh.getRange(1, 2, 1, width - 1).getDisplayValues()[0] : [];
  const dates = heads.filter(function (h) {
    return /^([A-Za-z]{3,9}\.?\s+\d{1,2}(st|nd|rd|th)?(,?\s*\d{4})?|\d{1,2}\/\d{1,2}(\/\d{2,4})?)$/.test(String(h).trim());
  });
  if (!dates.length) {
    throw new Error('The tab "' + TAB + '" has no clinic dates in row 1 (from column B), so WorkDash can\'t use it as a schedule.');
  }
  if (!sh.getRange(PLACE_FIRST_ROW, width).canEdit()) {
    throw new Error('This Google account can\'t edit the tab "' + TAB + '". Ask the owner of "' + book.getName() + '" for Editor access.');
  }
  return book;
}

// Run once from the editor. It only makes tabs that are missing; it never changes one that exists.
function setUp() {
  const sched = SCHEDULE_ID ? checkSchedule_() : book_(""), opd = book_(OPD_ID);
  if (!opd.getSheetByName(OPD_TAB)) {
    const sh = opd.insertSheet(OPD_TAB, 0);
    sh.getRange("A1").setValue("OPD PATIENTS").setFontSize(16).setFontWeight("bold");
    sh.getRange("A2").setValue("WorkDash fills this in. Each clinic day is a block of rows; the newest is on top, starting at row 34.");
    [40, 190, 90, 150, 260, 170, 60, 90, 110, 110, 110, 90].forEach(function (w, i) { sh.setColumnWidth(i + 1, w); });
  }
  if (!sched.getSheetByName(TAB)) {
    const sh = sched.insertSheet(TAB), days = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
    const want = days.indexOf(String(CLINIC_DAY).trim().toLowerCase());
    if (want < 0) throw new Error('CLINIC_DAY must be a day name, like "Tuesday"');
    const d = new Date(); d.setHours(12, 0, 0, 0);
    while (d.getDay() !== want) d.setDate(d.getDate() + 1);
    const heads = [], months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    for (let i = 0; i < 104; i++) { heads.push(months[d.getMonth()] + " " + d.getDate() + ", " + d.getFullYear()); d.setDate(d.getDate() + 7); }
    if (sh.getMaxColumns() < 105) sh.insertColumnsAfter(sh.getMaxColumns(), 105 - sh.getMaxColumns());
    sh.getRange(1, 1, READ_ROWS, 105).setNumberFormat("@");
    sh.getRange(1, 2, 1, 104).setValues([heads]).setFontWeight("bold");
    sh.getRange(1, 1, 5, 1).setValues([["DATE"], ["Holiday / event (blocks that day)"], [""], [""], ["Patients (rows " + PLACE_FIRST_ROW + "-" + PLACE_LAST_ROW + ")"]]);
    sh.setColumnWidth(1, 200); sh.setColumnWidths(2, 104, 150);
    sh.setFrozenRows(1); sh.setFrozenColumns(1);
  }
  wdSheets_();
  SpreadsheetApp.flush();
  Logger.log('Done. Follow-up schedule: tab "' + TAB + '" in "' + sched.getName() + '". Now: Deploy > New deployment > Web app.');
}

// Adds an empty block for a clinic day on top of the others (rows 34-51), like inserting it by hand.
function logNew_(body) {
  if (!ADD_BLOCKS) return { ok: false, error: "adding blocks is turned off in the script's settings" };
  const iso = String(body.date_iso || ""), m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(iso);
  if (!m) return { ok: false, error: "bad date" };
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = opdSheet_(), top = LOG_FIRST_ROW - 5;                        // row 34
    const have = logFindBlock_(sh, iso);
    if (have) return { ok: true, first_row: have.first_row };
    if (sh.getLastRow() >= top) sh.insertRowsBefore(top, LOG_BLOCK_STRIDE);   // older blocks move down
    const block = sh.getRange(top, 1, LOG_BLOCK_STRIDE, LOG_COLS);
    block.clear();
    const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    sh.getRange(top + 1, 1).setValue("OPD LOGSHEET").setFontWeight("bold").setFontSize(13);
    sh.getRange(top + 3, 1).setValue("DATE").setFontWeight("bold");
    sh.getRange(top + 3, 3).setNumberFormat("@").setValue(months[+m[2] - 1] + " " + (+m[3]) + ", " + m[1]).setFontWeight("bold");
    sh.getRange(top + 4, 1, 1, LOG_COLS).setValues([["NAME", "", "AGE/SEX", "CHIEF COMPLAINT", "DIAGNOSIS", "OTHER ILLNESS", "N/O/R", "REF. DEPT", "RESIDENT", "CONSULTANT", "DISPOSITION", "FOLLOW-UP"]])
      .setFontWeight("bold").setBackground("#dbe7f5");
    const rows = sh.getRange(LOG_FIRST_ROW, 1, LOG_PATIENT_ROWS, LOG_COLS);
    rows.setNumberFormat("@").setWrap(true).setVerticalAlignment("top");
    sh.getRange(LOG_FIRST_ROW, 1, LOG_PATIENT_ROWS, 1).setValues(Array.from({ length: LOG_PATIENT_ROWS }, function (_, i) { return [String(i + 1)]; }));
    sh.getRange(top + 4, 1, LOG_PATIENT_ROWS + 1, LOG_COLS).setBorder(true, true, true, true, true, true);
    SpreadsheetApp.flush();
    return { ok: true, first_row: LOG_FIRST_ROW };
  } finally {
    lock.releaseLock();
  }
}
