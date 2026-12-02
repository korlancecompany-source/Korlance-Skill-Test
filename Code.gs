/**
 * KORLANCE TEST CAMP - Google Apps Script backend
 * Bind this script to your Google Sheet (Extensions > Apps Script), paste this code, then Deploy > Web app.
 * Creates sheets: "Students" (main results), "Answers" (MCQ answer strings), "Code" (submitted code).
 * Resumes are stored in a Drive folder; the sheet shows a clickable "Open Resume" link.
 */
/* ===== SETTINGS (edit here, then Deploy > Manage deployments > New version) ===== */
const ACCESS_CODE = 'KTC2026';      // students must type this code to register. '' = no code needed
const TEST_START = '';              // e.g. '2026-11-16 10:00' (IST). '' = no start limit
const TEST_END = '';                // e.g. '2026-11-16 12:00' (IST). '' = no end limit
const CUTOFF_PERCENT = 60;          // Results sheet marks "Selected" at or above this percent
const REQUIRE_RESUME = true;       // resume upload is compulsory
const PRACTICAL_MAX_EACH = 10;      // max marks for each practical task (marks entered manually)
const REENTRY_RESET_WARNINGS = true; // when you allow re-entry, the student's tab warnings restart from 0 (the old warning log is kept)
const MAIL_FROM = 'muthukumaran@korlance.in';     // Shortlisted / Round 2 mails are sent from this id, whoever clicks the menu (see "Mail setup")
const MAIL_NAME = 'Korlance Team';              // sender display name
const MAIL_REPLY_TO = 'muthukumaran@korlance.in'; // students' replies come here
/* ----- AUTOMATION SETTINGS ----- */
const AUTO_REENTRY_BELOW = 0;         // Total Score (MCQ + coding) BELOW this -> re-entry is allowed automatically + mail. 0 = OFF (set 15 to turn on)
const REENTRY_MAIL = false;           // false = no mail is sent when re-entry is allowed (tell the student yourself)
const AUTO_REENTRY_EXTRA_MIN = 15;    // extra minutes given in the automatic re-entry
const AUTO_SHORTLIST_ABOVE = 29;      // Total Score ABOVE this (30 and more) -> Shortlisted mail goes automatically after the delay. 0 = off
const AUTO_SHORTLIST_DELAY_MIN = 60;  // delay in minutes (60 = one hour after the student submits)
const SKIP_ALREADY_MAILED = true;     // manual Shortlisted / Round 2 menus ask to skip students who already got that mail
const REMINDER_1_DAY = false;         // Round 2 reminder mail 1 day before the interview
const REMINDER_1_HOUR = true;         // Round 2 reminder mail 1 hour before the interview
const CALENDAR_INVITE = true;         // Round 2 mail also adds a Google Calendar event (with invite) for the student
const ROUND2_DURATION_MIN = 20;       // length of the calendar event
const MAIL_DAILY_LIMIT = 1500;        // our own daily cap: the script never sends more than this per day (Google's real limit: 100 Gmail, 1500 Workspace; the lower one wins)
const QUOTA_WARN_BELOW = 20;          // warn (and mail MAIL_FROM once a day) when this few mails are left today
/* ================================================================================ */
const RESUME_FOLDER = 'Korlance Resumes';
const HEADERS = ['Reg ID','Registered At','Name','College','Department','Scroll / Register No','Domain','Email','Mobile','Resume',
  'Status','MCQ Score','MCQ Total','Coding 1','Coding 2','Coding Marks','Coding Max','Total Score','Max Score','Tab Warnings','Warning Log','Time Taken (min)','Submit Reason','Submitted At','Re-entry','Re-entry Extra Min','Re-entry Count'];
const C_RE = 25, C_EXTRA = 26, C_CNT = 27;   // 1-based columns of the re-entry fields in the Students sheet

function onOpen() {
  SpreadsheetApp.getUi().createMenu('Korlance').addItem('Refresh Results', 'refreshResults').addItem('Recover unsubmitted tests (from autosave)', 'recoverUnsubmitted')
    .addSeparator().addItem('Allow re-entry for selected student', 'allowReentry').addItem('Cancel re-entry for selected student', 'cancelReentry')
    .addSeparator().addItem('Send SHORTLISTED mail (selected students)', 'sendShortlistedMail').addItem('Send ROUND 2 invitation + Meet link (selected students)', 'sendRound2Invite')
    .addSeparator().addItem('Show mail quota left today', 'showQuota')
    .addItem('Mail setup (run ONCE by muthukumaran@korlance.in)', 'setupMailTrigger').addToUi();
}
function refreshResults() { refreshResults_(); SpreadsheetApp.getActive().toast('Results sheet updated'); }

function doGet() { return ContentService.createTextOutput('Korlance Test Camp backend is running. Version 2026-11-17-reentry: register, submit, progress, feedback, re-entry.'); }

function doPost(e) {
  let d;
  try { d = JSON.parse(e.postData.contents); } catch (err) { return out({ ok: false, error: String(err) }); }
  try {
    let res;
    if (d.action === 'register') {
      const dup = dupCheck_(d); if (dup) return out(dup);
      const bad = precheck_(d); if (bad) return out({ ok: false, error: bad });
      const file = (d.resume && d.resume.data) ? saveResume_(d) : null;   // slow Drive upload happens OUTSIDE the lock
      res = withLock_(() => register_(d, file));
    } else if (d.action === 'submit') {
      res = withLock_(() => submit_(d));
      if (res.ok && res.mail) sendDone_(res.mail.name, res.mail.email, res.mail.domain, d.id, d.cert);   // mail AFTER the lock is released
      if (res.ok && res.mail) tryRefresh_();
      if (res.ok && res.mail) autoActions_(d);   // score rules: auto re-entry / delayed shortlist mail
      delete res.mail;
    } else if (d.action === 'progress') res = withLock_(() => progress_(d));
    else if (d.action === 'reenter') res = withLock_(() => reenter_(d));
    else if (d.action === 'feedback') res = withLock_(() => feedback_(d));
    else res = { ok: false, error: 'Unknown action' };
    return out(res);
  } catch (err) { return out({ ok: false, error: String(err) }); }
}
function withLock_(fn) { const lock = LockService.getScriptLock(); lock.waitLock(30000); try { return fn(); } finally { lock.releaseLock(); } }
function tryRefresh_() { const l = LockService.getScriptLock(); if (l.tryLock(10000)) { try { refreshResults_(); } catch (e) {} finally { l.releaseLock(); } } }
function out(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

function sheet_(name, headers) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    if (sh.getMaxColumns() < headers.length) sh.insertColumnsAfter(sh.getMaxColumns(), headers.length - sh.getMaxColumns());
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold').setBackground('#5b0fd1').setFontColor('#ffffff');
    sh.setFrozenRows(1);
  } else if (name === 'Students' && (sh.getMaxColumns() < HEADERS.length || sh.getRange(1, HEADERS.length).getValue() !== HEADERS[HEADERS.length - 1])) {
    // existing sheet from an older version: add the re-entry columns
    if (sh.getMaxColumns() < HEADERS.length) sh.insertColumnsAfter(sh.getMaxColumns(), HEADERS.length - sh.getMaxColumns());
    sh.getRange(1, C_RE, 1, HEADERS.length - C_RE + 1).setValues([HEADERS.slice(C_RE - 1)]).setFontWeight('bold').setBackground('#5b0fd1').setFontColor('#ffffff');
  }
  return sh;
}
function folder_() {
  const it = DriveApp.getFoldersByName(RESUME_FOLDER);
  return it.hasNext() ? it.next() : DriveApp.createFolder(RESUME_FOLDER);
}

function dupCheck_(d) {
  const sh = sheet_('Students', HEADERS);
  if (sh.getLastRow() < 2) return null;
  const rows = sh.getRange(2, 1, sh.getLastRow() - 1, HEADERS.length).getValues();
  const email = String(d.email).toLowerCase().trim(), phone = String(d.phone).replace(/\D/g, '').slice(-10);
  for (const r of rows) {
    const sameEmail = String(r[7]).toLowerCase().trim() === email;
    const samePhone = phone && String(r[8]).replace(/\D/g, '').slice(-10) === phone;
    if (sameEmail || samePhone) return { ok: false, duplicate: true, id: r[0], domainName: r[6], status: r[10], at: r[23] || r[1] || '', reenter: String(r[C_RE - 1]).toUpperCase() === 'ALLOWED' };
  }
  return null;
}
function newId_() {
  const used = {}, ss = SpreadsheetApp.getActiveSpreadsheet();
  ['Students', 'Answers', 'Practical', 'Code', 'Progress', 'Feedback'].forEach(n => {
    const s = ss.getSheetByName(n);
    if (s && s.getLastRow() > 1) s.getRange(2, 1, s.getLastRow() - 1, 1).getValues().forEach(r => { used[r[0]] = true; });
  });
  const day = Utilities.formatDate(new Date(), 'Asia/Kolkata', 'yyMMdd');
  let id; do { id = 'KTC-' + day + '-' + String(Math.floor(1000 + Math.random() * 9000)); } while (used[id]);
  return id;
}
function precheck_(d) {
  if (ACCESS_CODE && String(d.accessCode || '').trim().toLowerCase() !== ACCESS_CODE.toLowerCase())
    return 'Invalid access code. Please enter the code shared by the Korlance team.';
  const pd = s => Utilities.parseDate(s, 'Asia/Kolkata', 'yyyy-MM-dd HH:mm'), now = new Date();
  if (TEST_START && now < pd(TEST_START)) return 'The test has not started yet. It opens on ' + TEST_START + ' (IST).';
  if (TEST_END && now > pd(TEST_END)) return 'The test window is closed. Registration ended on ' + TEST_END + ' (IST).';
  if (REQUIRE_RESUME && !(d.resume && d.resume.data)) return 'Please upload your resume (PDF or Word).';
  return '';
}
function saveResume_(d) {
  const ext = (d.resume.name.split('.').pop() || 'pdf').toLowerCase();
  const safe = s => String(s).replace(/[^A-Za-z0-9]+/g, '_').slice(0, 30);
  const blob = Utilities.newBlob(Utilities.base64Decode(d.resume.data), d.resume.mime, safe(d.scroll) + '_' + safe(d.name) + '_' + safe(d.domain) + '.' + ext);
  const file = folder_().createFile(blob);
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  return file;
}
function register_(d, file) {
  const dup = dupCheck_(d);
  if (dup) { try { if (file) file.setTrashed(true); } catch (e) {} return dup; }
  const sh = sheet_('Students', HEADERS);
  const email = String(d.email).toLowerCase().trim();
  const id = newId_();
  const row = sh.getLastRow() + 1;
  const vals = [id, new Date(), d.name, d.college, d.dept, String(d.scroll), d.domainName, email, String(d.phone), '', 'Started', '', '', '', '', '', '', '', '', '', '', '', '', ''];
  while (vals.length < HEADERS.length) vals.push('');
  sh.getRange(row, 1, 1, HEADERS.length).setValues([vals]);
  sh.getRange(row, 6).setNumberFormat('@').setValue(String(d.scroll));
  sh.getRange(row, 9).setNumberFormat('@').setValue(String(d.phone));
  if (file) sh.getRange(row, 10).setFormula('=HYPERLINK("' + file.getUrl() + '","Open Resume")');
  else sh.getRange(row, 10).setValue('Not uploaded');
  sh.getRange(row, 2).setNumberFormat('dd-mmm-yyyy hh:mm');
  return { ok: true, id: id };
}

function submit_(d) {
  const sh = sheet_('Students', HEADERS);
  const last = sh.getLastRow();
  if (last < 2) return { ok: false, error: 'No registration found' };
  const ids = sh.getRange(2, 1, last - 1, 1).getValues().map(r => r[0]);
  const idx = ids.indexOf(d.id);
  if (idx < 0) return { ok: false, error: 'Registration ID not found' };
  const row = idx + 2;
  const cnt = Number(sh.getRange(row, C_CNT).getValue()) || 0;
  if (cnt !== (Number(d.rv) || 0)) return staleRes_();
  if (sh.getRange(row, 11).getValue() === 'Submitted') return { ok: true, note: 'already submitted' };
  if (cnt > 0) ['Answers', 'Practical', 'Code'].forEach(n => delRows_(n, d.id));   // student re-entered: replace the earlier submission's rows
  const c1 = d.coding[0], c2 = d.coding[1];
  const fmt = c => c ? c.passed + '/' + c.total + ' (' + c.marks + ' marks)' : '-';
  sh.getRange(row, 11, 1, 14).setValues([[ 'Submitted', d.mcqScore, d.mcqTotal, fmt(c1), fmt(c2), d.codingMarks, d.codingMax, d.totalScore, d.maxScore,
    d.warnings, d.warnLog, d.minutes, d.reason, new Date() ]]);
  sh.getRange(row, 24).setNumberFormat('dd-mmm-yyyy hh:mm');
  if (d.warnings > 0) sh.getRange(row, 20).setBackground('#ffd6d8');

  const ans = sheet_('Answers', ['Reg ID', 'Name', 'Domain', 'MCQ answers (question no : chosen option, + = correct)']);
  ans.appendRow([d.id, sh.getRange(row, 3).getValue(), sh.getRange(row, 7).getValue(), d.answers]);
  if (d.practical && d.practical.length) {
    const ps = sheet_('Practical', ['Reg ID', 'Name', 'Domain', 'Task', 'Answer', 'Marks (enter manually)']);
    d.practical.forEach(p => ps.appendRow([d.id, sh.getRange(row, 3).getValue(), sh.getRange(row, 7).getValue(), p.title, String(p.answer).slice(0, 45000), '']));
  }
  if (d.coding.length) {
    const cs = sheet_('Code', ['Reg ID', 'Name', 'Problem', 'Language', 'Passed', 'Total', 'Marks', 'Submitted code']);
    d.coding.forEach(c => cs.appendRow([d.id, sh.getRange(row, 3).getValue(), c.title, c.lang, c.passed, c.total, c.marks, String(c.code).slice(0, 45000)]));
  }
  try {   // keep the Progress sheet equal to the final state, so a later re-entry restores exactly what was submitted
    const pd = Object.assign({}, d); delete pd.cert;
    pd.coding = (d.coding || []).map(c => Object.assign({}, c)); pd.practical = (d.practical || []).map(p => Object.assign({}, p));
    writeProgress_(pd, sh, row);
  } catch (e) {}
  return { ok: true, mail: { name: sh.getRange(row, 3).getValue(), email: sh.getRange(row, 8).getValue(), domain: sh.getRange(row, 7).getValue() } };
}

/* ---------- "Test completed" email (with certificate PDF attached) ----------
   Goes from MAIL_FROM: queued in "Mail Queue" and sent by the 1-minute trigger (Korlance > Mail setup).
   If the web app itself runs as MAIL_FROM it is sent immediately. */
function doneMail_(name, domain, id, when, hasCert) {
  const certLine = hasCert ? 'Your participation certificate is attached to this email.' : '';
  const text = 'Hi ' + name + ',\n\nYou have successfully completed the Korlance Test Camp assessment.\n\n' +
    'Domain: ' + domain + '\nRegistration ID: ' + id + '\nSubmitted at: ' + when + ' (IST)\n\n' +
    'Your responses have been recorded. The result will be announced by the Korlance Team. Please wait for their communication.\n' + certLine + '\n\n' +
    'All the best!\nKorlance Team\nBuild Today. Lead Tomorrow.\n\n(This is an automated confirmation. If it reached your Spam folder, please mark it as Not spam.)';
  const html = mailFrame_('<p>Hi <b>' + esc_(name) + '</b>,</p>' +
    '<p>You have <b>successfully completed</b> the Korlance Test Camp assessment.</p>' +
    '<table style="border-collapse:collapse;font-size:14px;margin:12px 0">' + tr_('Domain', esc_(domain)) + tr_('Registration ID', esc_(id)) + tr_('Submitted at', esc_(when) + ' (IST)') + '</table>' +
    '<p>Your responses have been recorded. The <b>result will be announced by the Korlance Team</b>. Please wait for their communication.</p>' +
    (hasCert ? '<p><b>Your participation certificate is attached to this email.</b></p>' : '') +
    '<p style="font-size:12px;color:#6b5f8f">This is an automated confirmation. If it reached your Spam folder, please mark it as Not spam.</p>');
  return { subject: 'Korlance Test Camp: Test Completed (' + id + ')', text: text, html: html };
}
function sendDone_(name, email, domain, id, cert) {
  if (!email) return;                                   // never block the submission if the email fails
  const when = Utilities.formatDate(new Date(), 'Asia/Kolkata', 'dd MMM yyyy, hh:mm a');
  let eff = ''; try { eff = Session.getEffectiveUser().getEmail() || ''; } catch (e) {}
  const certBlob = () => Utilities.newBlob(Utilities.base64Decode(cert), 'application/pdf', 'Korlance_Participation_Certificate_' + id + '.pdf');
  const direct = () => {                                // send right now from whoever runs the web app
    const m = doneMail_(name, domain, id, when, !!cert), o = { to: String(email), subject: m.subject, body: m.text, htmlBody: m.html, name: MAIL_NAME, replyTo: MAIL_REPLY_TO };
    if (cert) { try { o.attachments = [certBlob()]; } catch (e2) {} }
    MailApp.sendEmail(o);
  };
  try {
    if (eff && eff.toLowerCase() === MAIL_FROM.toLowerCase()) { direct(); return; }
    let fileId = '';
    if (cert) fileId = saveCert_(cert, id);   // if the PDF could not be stored the mail is still queued (without certificate); it never goes from another account
    queueOne_(T_DONE, { id: id, name: name, email: String(email), domain: domain }, '', when, fileId);
  } catch (err) { /* never send from another account: the mail stays out of the queue, the submission is not blocked */ }
}
function saveCert_(cert, id) {
  try {
    const it = DriveApp.getFoldersByName('Korlance Certificates (mail temp)'), fo = it.hasNext() ? it.next() : DriveApp.createFolder('Korlance Certificates (mail temp)');
    const f = fo.createFile(Utilities.newBlob(Utilities.base64Decode(cert), 'application/pdf', 'Korlance_Participation_Certificate_' + id + '.pdf'));
    try { f.addViewer(MAIL_FROM); } catch (e) {}        // so MAIL_FROM's trigger can attach it
    return f.getId();
  } catch (e) { return ''; }
}

/* ---------- feedback from the final page ---------- */
function feedback_(d) {
  const st = sheet_('Students', HEADERS), last = st.getLastRow();
  let name = '', domain = '';
  if (last > 1) { const r = st.getRange(2, 1, last - 1, 7).getValues().find(x => x[0] === d.id); if (r) { name = r[2]; domain = r[6]; } }
  const fb = sheet_('Feedback', ['Reg ID', 'Name', 'Domain', 'Rating (1-5)', 'Difficulty', 'Comments', 'At']);
  fb.appendRow([d.id, name, domain, Number(d.rating) || '', d.difficulty || '', String(d.comment || '').slice(0, 2000), new Date()]);
  fb.getRange(fb.getLastRow(), 7).setNumberFormat('dd-mmm-yyyy hh:mm');
  return { ok: true };
}

/* ---------- Results sheet: rank + Selected / Not selected ---------- */
function refreshResults_() {
  const st = sheet_('Students', HEADERS);
  if (st.getLastRow() < 2) return;
  const rows = st.getRange(2, 1, st.getLastRow() - 1, HEADERS.length).getValues().filter(r => r[10] === 'Submitted');
  const prac = {}, ps = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Practical');
  if (ps && ps.getLastRow() > 1) ps.getRange(2, 1, ps.getLastRow() - 1, 6).getValues().forEach(r => {
    const key = r[0] + '|' + String(r[2]).trim() + '|' + String(r[1]).trim().toLowerCase(), o = prac[key] || (prac[key] = { sum: 0, n: 0, blank: 0 }); o.n++;
    if (r[5] === '' || r[5] === null) o.blank++; else o.sum += Number(r[5]) || 0;
  });
  const list = rows.map(r => {
    const p = prac[r[0] + '|' + String(r[6]).trim() + '|' + String(r[2]).trim().toLowerCase()] || { sum: 0, n: 0, blank: 0 };
    const total = (Number(r[17]) || 0) + p.sum, max = (Number(r[18]) || 0) + p.n * PRACTICAL_MAX_EACH;
    return { r: r, p: p, total: total, max: max, pct: max ? total / max * 100 : 0 };
  }).sort((a, b) => b.pct - a.pct || (Number(a.r[21]) || 0) - (Number(b.r[21]) || 0));
  const head = ['Rank', 'Reg ID', 'Name', 'College', 'Department', 'Register No', 'Domain', 'Email', 'MCQ', 'Coding', 'Practical', 'Total', 'Max', 'Percent', 'Result', 'Tab Warnings', 'Time (min)'];
  const rs = sheet_('Results', head);
  if (rs.getLastRow() > 1) rs.getRange(2, 1, rs.getLastRow() - 1, head.length).clearContent().setBackground(null);
  if (!list.length) return;
  const data = list.map((x, i) => [i + 1, x.r[0], x.r[2], x.r[3], x.r[4], String(x.r[5]), x.r[6], x.r[7], x.r[11], x.r[15] === '' ? '-' : x.r[15],
    x.p.n ? (x.p.blank ? 'Pending' : x.p.sum) : '-', x.total, x.max, Math.round(x.pct * 10) / 10,
    x.p.blank ? 'Practical pending' : (x.pct >= CUTOFF_PERCENT ? 'Selected' : 'Not selected'), x.r[19], x.r[21]]);
  rs.getRange(2, 1, data.length, head.length).setValues(data);
  rs.getRange(2, 6, data.length, 1).setNumberFormat('@');
  rs.getRange(2, 15, data.length, 1).setBackgrounds(data.map(r => [r[14] === 'Selected' ? '#d4f5e4' : (r[14] === 'Not selected' ? '#ffd6d8' : '#fff3cd')]));
}

/* Run this ONCE from the editor to give the script permission to send email */
function authorizeMail() { Logger.log('Mails left today: ' + MailApp.getRemainingDailyQuota()); }

/* ---------- autosave: the browser sends progress every minute, so nothing is lost ---------- */
function progress_(d) {
  const st = sheet_('Students', HEADERS), last = st.getLastRow();
  if (last < 2) return { ok: false, error: 'No registration found' };
  const idx = st.getRange(2, 1, last - 1, 1).getValues().map(r => r[0]).indexOf(d.id);
  if (idx < 0) return { ok: false, error: 'Registration ID not found' };
  const srow = idx + 2;
  if ((Number(st.getRange(srow, C_CNT).getValue()) || 0) !== (Number(d.rv) || 0)) return staleRes_();
  if (st.getRange(srow, 11).getValue() === 'Submitted') return { ok: true, note: 'already submitted' };
  writeProgress_(d, st, srow);
  return { ok: true };
}
function writeProgress_(d, st, srow) {
  const pg = sheet_('Progress', ['Reg ID', 'Name', 'Domain', 'Last saved', 'MCQ answered', 'MCQ score so far', 'Coding marks so far', 'Practical chars', 'Tab warnings', 'Payload (JSON)']);
  (d.coding || []).forEach(c => { c.code = String(c.code || '').slice(0, 6000); });
  (d.practical || []).forEach(p => { p.answer = String(p.answer || '').slice(0, 4000); });
  let json = JSON.stringify(d); if (json.length > 49000) json = JSON.stringify(Object.assign({}, d, { coding: (d.coding || []).map(c => Object.assign({}, c, { code: String(c.code).slice(0, 1500) })) }));
  const answered = String(d.answers || '').split(' ').filter(x => x && !/^\d+:-/.test(x)).length;
  const pchars = (d.practical || []).reduce((n, p) => n + String(p.answer || '').length, 0);
  const pids = pg.getLastRow() > 1 ? pg.getRange(2, 1, pg.getLastRow() - 1, 1).getValues().map(r => r[0]) : [];
  const k = pids.indexOf(d.id), row = k < 0 ? pg.getLastRow() + 1 : k + 2;
  pg.getRange(row, 1, 1, 10).setValues([[d.id, st.getRange(srow, 3).getValue(), st.getRange(srow, 7).getValue(), new Date(), answered, d.mcqScore, d.codingMarks, pchars, d.warnings, json.slice(0, 49500)]]);
  pg.getRange(row, 4).setNumberFormat('dd-mmm-yyyy hh:mm:ss');
}
/* Menu: Korlance > Recover unsubmitted tests. For students whose final submit never reached the sheet, it
   fills their Students/Answers/Code/Practical rows from the last autosave. */
function recoverUnsubmitted() {
  const ss = SpreadsheetApp.getActiveSpreadsheet(), pg = ss.getSheetByName('Progress');
  if (!pg || pg.getLastRow() < 2) { SpreadsheetApp.getActive().toast('No autosaved progress found'); return; }
  let n = 0;
  withLock_(() => {
    const st = sheet_('Students', HEADERS), pending = {};
    st.getRange(2, 1, st.getLastRow() - 1, HEADERS.length).getValues().forEach(r => { if (r[10] !== 'Submitted') pending[r[0]] = { rv: Number(r[C_CNT - 1]) || 0 }; });
    pg.getRange(2, 1, pg.getLastRow() - 1, 10).getValues().forEach(r => {
      if (!pending[r[0]] || !r[9]) return;
      try { const d = JSON.parse(r[9]); d.reason = 'Recovered from autosave (student did not submit)'; d.rv = pending[r[0]].rv; if (submit_(d).ok) n++; } catch (e) {}
    });
  });
  tryRefresh_();
  SpreadsheetApp.getActive().toast(n + ' unsubmitted test(s) recovered from autosave');
}

/* =====================================================================================
   RE-ENTRY: let a student back in after an accidental close / network problem / wrong auto-submit.
   Menu: Korlance > Allow re-entry for selected student  (select the student's row in "Students" first).
   The student then opens the test link, clicks "Re-enter here" and types the same email + mobile.
   ===================================================================================== */
function staleRes_() { return { ok: false, stale: true, error: 'This test was re-opened in another window. Continue there.' }; }
function delRows_(name, id) {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sh || sh.getLastRow() < 2) return;
  const v = sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues();
  for (let i = v.length - 1; i >= 0; i--) if (v[i][0] === id) sh.deleteRow(i + 2);
}
function logRe_(event, r, extra, note) {
  const lg = sheet_('Re-entry Log', ['At', 'Reg ID', 'Name', 'Event', 'By', 'Status then', 'Tab warnings then', 'Extra min', 'Note']);
  let by = ''; try { by = Session.getActiveUser().getEmail(); } catch (e) {}
  lg.appendRow([new Date(), r[0], r[2], event, by, r[10], r[19], extra, note || '']);
  lg.getRange(lg.getLastRow(), 1).setNumberFormat('dd-mmm-yyyy hh:mm:ss');
}
function findStudent_(id) {
  const sh = sheet_('Students', HEADERS), last = sh.getLastRow();
  if (last < 2) return null;
  const rows = sh.getRange(2, 1, last - 1, HEADERS.length).getValues(), i = rows.findIndex(r => r[0] === id);
  return i < 0 ? null : { sh: sh, row: i + 2, v: rows[i] };
}
/* core (also used by the menu): mark the student as allowed to come back */
function allowReentry_(id, extra, note) {
  return withLock_(() => {
    const t = findStudent_(id); if (!t) return null;
    t.sh.getRange(t.row, C_RE, 1, 2).setValues([['ALLOWED', extra]]);
    t.sh.getRange(t.row, C_RE).setBackground('#fff3cd');
    logRe_('ALLOWED', t.v, extra, note || '');
    return t.v;
  });
}
function cancelReentry_(id) {
  return withLock_(() => {
    const t = findStudent_(id); if (!t || String(t.v[C_RE - 1]).toUpperCase() !== 'ALLOWED') return null;
    t.sh.getRange(t.row, C_RE, 1, 2).setValues([['', '']]).setBackground(null);
    logRe_('CANCELLED', t.v, '', '');
    return t.v;
  });
}
function pickStudent_(title) {
  const ui = SpreadsheetApp.getUi(), act = SpreadsheetApp.getActiveSheet();
  let id = '';
  const rg = act.getActiveRange();
  if (rg && rg.getRow() >= 2) id = String(act.getRange(rg.getRow(), act.getName() === 'Results' ? 2 : 1).getValue()).trim();
  if (!/^KTC-/.test(id)) {
    const p = ui.prompt(title, 'Select the student\'s row in the "Students" sheet first, or type the Reg ID here (e.g. KTC-261117-1234):', ui.ButtonSet.OK_CANCEL);
    if (p.getSelectedButton() !== ui.Button.OK) return null;
    id = p.getResponseText().trim();
  }
  const t = findStudent_(id);
  if (!t) { ui.alert(title, 'Reg ID "' + id + '" was not found in the Students sheet.', ui.ButtonSet.OK); return null; }
  return t;
}
function allowReentry() {
  const ui = SpreadsheetApp.getUi(), t = pickStudent_('Allow re-entry'); if (!t) return;
  const v = t.v;
  const r = ui.prompt('Allow re-entry',
    v[2] + ' (' + v[6] + ')\nReg ID: ' + v[0] + '\nStatus: ' + v[10] + '  |  Tab warnings: ' + (v[19] || 0) + '  |  Time used: ' + (v[21] || '-') + ' min\n\n' +
    'Extra minutes to give?\n0 = only the time the student still had left (the time spent offline is not counted).\nIf the time had already run out, enter extra minutes (e.g. 15).',
    ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return;
  const extra = Number(r.getResponseText().trim() || 0);
  if (isNaN(extra) || extra < 0 || extra > 180) { ui.alert('Enter a number between 0 and 180.'); return; }
  allowReentry_(v[0], extra);
  let mailMsg = '';
  const em = String(v[7]).trim();
  if (!REENTRY_MAIL) mailMsg = '\n\n(Re-entry mail is OFF in settings, so no mail was sent. Please tell the student yourself.)';
  else if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) {
    try {
      queueOne_(T_RE, { id: v[0], name: String(v[2]), email: em, domain: String(v[6]) }, '', String(extra), '');
      if (isSender_()) processQueue_(10);
      mailMsg = '\n\nA mail with the re-entry steps is ' + (isSender_() ? 'sent' : 'queued (goes from ' + MAIL_FROM + ' within about 1 minute)') + ' to ' + em + '.';
    } catch (e) { mailMsg = '\n\n(Could not queue the mail to the student: ' + e + ')'; }
  } else mailMsg = '\n\n(No valid email for this student, so no mail was sent.)';
  ui.alert('Re-entry allowed', v[2] + ' can now come back.' + mailMsg + '\n\nThe student has to:\n1) close any other window/device running the test\n2) open the test link and click "Re-enter here"\n3) type the same email and mobile number used at registration.', ui.ButtonSet.OK);
}
function cancelReentry() {
  const ui = SpreadsheetApp.getUi(), t = pickStudent_('Cancel re-entry'); if (!t) return;
  const v = cancelReentry_(t.v[0]);
  SpreadsheetApp.getActive().toast(v ? 'Re-entry cancelled for ' + v[2] : 'That student has no pending re-entry');
}
/* student side: called by the website with email + mobile */
function reenter_(d) {
  const st = sheet_('Students', HEADERS), last = st.getLastRow();
  if (last < 2) return { ok: false, error: 'No registration found.' };
  const email = String(d.email || '').toLowerCase().trim(), phone = String(d.phone || '').replace(/\D/g, '').slice(-10);
  const rows = st.getRange(2, 1, last - 1, HEADERS.length).getValues();
  const i = rows.findIndex(r => phone && String(r[7]).toLowerCase().trim() === email && String(r[8]).replace(/\D/g, '').slice(-10) === phone);
  if (i < 0) return { ok: false, error: 'No registration found with this email and mobile number. Use exactly the details you registered with.' };
  const r = rows[i], row = i + 2;
  if (String(r[C_RE - 1]).toUpperCase() !== 'ALLOWED') return { ok: false, error: 'Re-entry is not allowed for you yet. Please tell the Korlance team, and try again after they allow it.' };
  const extra = Number(r[C_EXTRA - 1]) || 0, total = Math.min(Math.max(Number(d.totalMinutes) || 60, 1), 300);
  let snap = null;
  const pg = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Progress');
  if (pg && pg.getLastRow() > 1) {
    const pr = pg.getRange(2, 1, pg.getLastRow() - 1, 10).getValues().find(x => x[0] === r[0]);
    if (pr && pr[9]) { try { snap = JSON.parse(pr[9]); } catch (e) { snap = { broken: true }; } }
  }
  const used = snap ? (Number(snap.minutes) || Number(r[21]) || 0) : 0, remaining = total - used + extra;
  if (snap && remaining < 0.5) return { ok: false, error: 'No time is left for your test. Ask the Korlance team to allow re-entry with extra minutes.' };
  const cnt = (Number(r[C_CNT - 1]) || 0) + 1;
  st.getRange(row, 11).setValue('Re-entered');
  st.getRange(row, C_RE, 1, 3).setValues([['USED', extra, cnt]]);
  st.getRange(row, C_RE).setBackground('#d4f5e4');
  logRe_('RE-ENTERED (#' + cnt + ')', r, extra, r[10] === 'Submitted' ? 'Earlier submission: MCQ ' + r[11] + '/' + r[12] + ', coding ' + r[15] + '/' + r[16] + ', total ' + r[17] + '/' + r[18] + ' (' + r[22] + ')' : '');
  return { ok: true, id: r[0], domainName: r[6], student: { name: r[2], college: r[3], dept: r[4], scroll: String(r[5]), email: String(r[7]), phone: String(r[8]) },
    snap: snap, usedMin: used, remainingMin: remaining, resetWarnings: REENTRY_RESET_WARNINGS, rv: cnt };
}


/* =====================================================================================
   MANUAL MAILS: "Shortlisted" mail + "Round 2 invitation" (Google Meet link)
   Anyone with edit access can click the menu; the mails ALWAYS go from MAIL_FROM.
   How: the menu puts the mails in the "Mail Queue" sheet; a 1-minute trigger that was set up by MAIL_FROM
   (Korlance > Mail setup, run ONCE while logged in as MAIL_FROM) sends them from that account.
   If MAIL_FROM himself clicks the menu, the mails are sent immediately.
   Use: select student rows in "Students" (or "Results") > Korlance > Send SHORTLISTED / Send ROUND 2 (asks Meet link + date/time).
   The "Mail Queue" sheet shows Pending / Sent / Failed for every mail.
   ===================================================================================== */
const MAIL_Q = 'Mail Queue';
const MAIL_Q_HEAD = ['Queued At', 'Reg ID', 'Name', 'Email', 'Domain', 'Mail Type', 'Meet Link', 'Round 2 Date & Time', 'Queued By', 'Status', 'Sent At', 'Error', 'Attachment (file id)', 'Send After', 'Interview Start', 'Reminder 1 Day', 'Reminder 1 Hour', 'Calendar Invite'];
const T_SHORT = 'Shortlisted', T_R2 = 'Round 2 Invite', T_DONE = 'Test Completed', T_RE = 'Re-entry Allowed';
const T_REM_D = 'Round 2 Reminder (1 day)', T_REM_H = 'Round 2 Reminder (1 hour)';
const MAILED_SHEET = 'Mailed List';
const TEST_SITE_URL = '';   // optional: your test website link; if filled, it is shown in the re-entry mail


function esc_(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function me_() { try { return Session.getActiveUser().getEmail() || Session.getEffectiveUser().getEmail() || ''; } catch (e) { return ''; } }
function isSender_() { return me_().toLowerCase() === MAIL_FROM.toLowerCase(); }

/* ---------- one-time setup, run by MAIL_FROM: installs the 1-minute sender trigger ---------- */
function setupMailTrigger() {
  const ui = SpreadsheetApp.getUi(), me = me_();
  if (me.toLowerCase() !== MAIL_FROM.toLowerCase()) {
    ui.alert('Mail setup', 'This must be done while logged in as ' + MAIL_FROM + '.\nYou are logged in as ' + (me || 'an unknown account') + '.\n\nOpen this sheet with ' + MAIL_FROM + ' and click Korlance > Mail setup again.', ui.ButtonSet.OK); return;
  }
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'processMailQueue').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('processMailQueue').timeBased().everyMinutes(1).create();
  ui.alert('Mail setup', 'Done! From now on, whoever clicks the Shortlisted / Round 2 menu, the mails will go from ' + MAIL_FROM + ' within about 1 minute.\n\nMails left today: ' + MailApp.getRemainingDailyQuota(), ui.ButtonSet.OK);
}

/* ---------- read the selected rows ---------- */
function prepareMail_(title) {
  const ui = SpreadsheetApp.getUi(), sh = SpreadsheetApp.getActiveSheet(), nm = sh.getName(), last = sh.getLastRow();
  if (nm !== 'Students' && nm !== 'Results') { ui.alert(title, 'Open the "Students" or "Results" sheet and select the student rows first.', ui.ButtonSet.OK); return null; }
  const rl = sh.getActiveRangeList();
  if (last < 2 || !rl) { ui.alert(title, 'Select at least one student row first.', ui.ButtonSet.OK); return null; }
  const idCol = nm === 'Results' ? 2 : 1;                 // Reg ID column; Name = col 3, Domain = col 7, Email = col 8 in both sheets
  const data = sh.getRange(1, 1, last, 8).getValues(), picked = {};
  rl.getRanges().forEach(rg => { for (let r = rg.getRow(); r < rg.getRow() + rg.getNumRows(); r++) if (r >= 2 && r <= last) picked[r] = true; });
  const list = [], skipped = [], seen = {};
  Object.keys(picked).map(Number).sort((a, b) => a - b).forEach(r => {
    const v = data[r - 1], id = String(v[idCol - 1]).trim(), name = String(v[2]).trim(), email = String(v[7]).trim();
    if (!/^KTC-/.test(id)) return;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { skipped.push(name || id); return; }
    if (seen[email.toLowerCase()]) return;
    seen[email.toLowerCase()] = true;
    list.push({ id: id, name: name, domain: String(v[6]).trim(), email: email });
  });
  if (!list.length) { ui.alert(title, 'No student rows with a valid email are selected.', ui.ButtonSet.OK); return null; }
  return { list: list, skipped: skipped, me: me_(), sheet: sh };
}
/* Reg IDs that already have this mail type Sent or Pending in the Mail Queue */
function sentIdMap_(type) {
  const q = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MAIL_Q), m = {};
  if (!q || q.getLastRow() < 2) return m;
  q.getRange(2, 1, q.getLastRow() - 1, 10).getValues().forEach(r => { if (r[5] === type && (r[9] === 'Sent' || r[9] === 'Pending')) m[r[1]] = true; });
  return m;
}
/* DUPLICATE GUARD: asks to skip students who already got this mail. Returns false = stop. */
function dupGuard_(title, type, p) {
  if (!SKIP_ALREADY_MAILED) return true;
  const ui = SpreadsheetApp.getUi(), done = sentIdMap_(type), dups = p.list.filter(s => done[s.id]);
  if (!dups.length) return true;
  const fresh = p.list.length - dups.length, names = dups.map(s => s.name);
  const a = ui.alert(title, dups.length + ' of the ' + p.list.length + ' selected student(s) already got this mail (Sent / Pending):\n\n' + names.slice(0, 10).join(', ') + (names.length > 10 ? ' ... +' + (names.length - 10) + ' more' : '') +
    '\n\nYES = SKIP them (send only to the ' + fresh + ' new student(s))\nNO = send to everyone again\nCANCEL = stop', ui.ButtonSet.YES_NO_CANCEL);
  if (a === ui.Button.CANCEL) return false;
  if (a === ui.Button.YES) {
    p.list = p.list.filter(s => !done[s.id]);
    if (!p.list.length) { ui.alert(title, 'Everyone selected already got this mail. Nothing to send.', ui.ButtonSet.OK); return false; }
  }
  return true;
}
/* ---------- daily quota ---------- */
function dayKey_() { return Utilities.formatDate(new Date(), 'Asia/Kolkata', 'yyyyMMdd'); }
function saveQuota_(left) { PropertiesService.getScriptProperties().setProperty('QUOTA', JSON.stringify({ left: left, at: Date.now() })); }
/* the quota belongs to MAIL_FROM: live if he is running, otherwise the last value his trigger saved (max 6 h old) */
function quotaLeft_() {
  if (isSender_()) { const q = effLeft_(); saveQuota_(q); return { left: q, live: true }; }
  try { const o = JSON.parse(PropertiesService.getScriptProperties().getProperty('QUOTA') || ''); if (o && Date.now() - o.at < 6 * 3600000) return { left: o.left, live: false }; } catch (e) {}
  return { left: null, live: false };
}
/* mails already Sent today (IST) according to the Mail Queue */
function sentToday_() {
  const q = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MAIL_Q);
  if (!q || q.getLastRow() < 2) return 0;
  const today = dayKey_();
  return q.getRange(2, 10, q.getLastRow() - 1, 2).getValues().filter(r => r[0] === 'Sent' && r[1] instanceof Date && Utilities.formatDate(r[1], 'Asia/Kolkata', 'yyyyMMdd') === today).length;
}
function effLeft_() { return Math.max(0, Math.min(MailApp.getRemainingDailyQuota(), MAIL_DAILY_LIMIT - sentToday_())); }
function pendingCount_() {
  const q = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MAIL_Q);
  if (!q || q.getLastRow() < 2) return 0;
  return q.getRange(2, 10, q.getLastRow() - 1, 1).getValues().filter(r => r[0] === 'Pending').length;
}
function quotaWarn_(n) {
  const q = quotaLeft_(); if (q.left === null) return '';
  const pend = pendingCount_(), need = n + pend, after = q.left - need;
  if (after < 0) return '\n\nQUOTA WARNING: only ' + q.left + ' mail(s) left today (limit ' + MAIL_DAILY_LIMIT + '/day), but ' + need + ' are needed (' + n + ' new + ' + pend + ' already pending). The extra mails stay Pending and go out after the quota resets.';
  if (after <= QUOTA_WARN_BELOW) return '\n\nQuota note: after this only about ' + after + ' mail(s) will be left today (limit ' + MAIL_DAILY_LIMIT + '/day).';
  return '';
}
function showQuota() {
  const q = quotaLeft_(), ui = SpreadsheetApp.getUi();
  ui.alert('Mail quota', q.left === null ? 'Not known yet. It is saved every time the mail trigger runs as ' + MAIL_FROM + ' (do Mail setup once).' :
    q.left + ' mail(s) left today (limit ' + MAIL_DAILY_LIMIT + '/day).' + (q.live ? '' : '\n(Value from ' + MAIL_FROM + '\'s trigger, saved recently.)') + '\nPending in queue: ' + pendingCount_(), ui.ButtonSet.OK);
}
function quotaAlert_(left) {      // once a day, mail MAIL_FROM
  const props = PropertiesService.getScriptProperties();
  if (props.getProperty('QUOTA_ALERT_DAY') === dayKey_()) return;
  props.setProperty('QUOTA_ALERT_DAY', dayKey_());
  try { MailApp.sendEmail(MAIL_FROM, 'Korlance: mail quota low (' + left + ' left today)', 'Only ' + left + ' mail(s) are left in today\'s quota (limit ' + MAIL_DAILY_LIMIT + '/day). Pending mails in "Mail Queue" will wait until the quota resets.'); } catch (e) {}
}
function confirmMail_(title, what, type, p, extra) {
  const ui = SpreadsheetApp.getUi(), names = p.list.map(s => s.name);
  let msg = 'Send "' + what + '" to ' + p.list.length + ' student(s)?\n\n' + names.slice(0, 10).join(', ') + (names.length > 10 ? ' ... +' + (names.length - 10) + ' more' : '') + '\n\nFrom: ' + MAIL_FROM;
  if (extra) msg += '\n' + extra;
  if (p.skipped.length) msg += '\n\nSkipped (no valid email): ' + p.skipped.join(', ');
  msg += quotaWarn_(p.list.length);
  return ui.alert(title, msg, ui.ButtonSet.YES_NO) === ui.Button.YES;
}

/* ---------- AUTOMATIC score rules, run after each submission ---------- */
function alreadyMailed_(type, id) { return !!sentIdMap_(type)[id]; }
function autoActions_(d) {
  try {
    const sc = Number(d.totalScore); if (isNaN(sc)) return;
    const t = findStudent_(d.id); if (!t) return;
    const s = { id: String(t.v[0]), name: String(t.v[2]), email: String(t.v[7]).trim(), domain: String(t.v[6]).trim() };
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.email)) return;
    const cnt = Number(t.v[C_CNT - 1]) || 0, allowed = String(t.v[C_RE - 1]).toUpperCase() === 'ALLOWED';
    if (AUTO_REENTRY_BELOW > 0 && sc < AUTO_REENTRY_BELOW) {
      if (cnt > 0 || allowed) return;                       // only ONE automatic re-entry per student, never a loop
      allowReentry_(s.id, AUTO_REENTRY_EXTRA_MIN, 'AUTO: score ' + sc + ' is below ' + AUTO_REENTRY_BELOW);
      if (REENTRY_MAIL) queueOne_(T_RE, s, '', String(AUTO_REENTRY_EXTRA_MIN), '');
    } else if (AUTO_SHORTLIST_ABOVE > 0 && sc > AUTO_SHORTLIST_ABOVE) {
      if (alreadyMailed_(T_SHORT, s.id)) return;           // duplicate guard
      queueOne_(T_SHORT, s, '', '', '', new Date(Date.now() + AUTO_SHORTLIST_DELAY_MIN * 60000));
    }
  } catch (e) {}
}

/* ---------- queue + send ---------- */
function qSheet_() {
  const q = sheet_(MAIL_Q, MAIL_Q_HEAD);
  const L = MAIL_Q_HEAD.length;
  if (q.getRange(1, L).getValue() !== MAIL_Q_HEAD[L - 1]) {   // older Mail Queue sheet: add the new column headers
    if (q.getMaxColumns() < L) q.insertColumnsAfter(q.getMaxColumns(), L - q.getMaxColumns());
    q.getRange(1, 13, 1, L - 12).setValues([MAIL_Q_HEAD.slice(12)]).setFontWeight('bold').setBackground('#5b0fd1').setFontColor('#ffffff');
  }
  return q;
}
/* queue ONE mail (used by test-completed, re-entry, reminder and auto-shortlist mails). sendAfter = optional Date: not sent before that time */
function queueOne_(type, s, link, when, attach, sendAfter) {
  const lock = LockService.getDocumentLock(); lock.waitLock(25000);
  try {
    const q = qSheet_(), row = q.getLastRow() + 1;
    q.getRange(row, 7, 1, 2).setNumberFormat('@');
    q.getRange(row, 1, 1, MAIL_Q_HEAD.length).setValues([[new Date(), s.id, s.name, s.email, s.domain, type, link || '', when || '', me_() || 'website', 'Pending', '', '', attach || '', sendAfter || '', '', '', '', '']]);
    q.getRange(row, 1).setNumberFormat('dd-mmm-yyyy hh:mm:ss');
    q.getRange(row, 14).setNumberFormat('dd-mmm-yyyy hh:mm');
  } finally { lock.releaseLock(); }
}
function queueMails_(type, p, meta) {
  const q = qSheet_(), now = new Date(), start = q.getLastRow() + 1, n = p.list.length;
  const rows = p.list.map(s => [now, s.id, s.name, s.email, s.domain, type, meta.link || '', s.when || meta.when || '', p.me, 'Pending', '', '', '', '', s.whenDate || '', '', '', (type === T_R2 && s.whenDate && CALENDAR_INVITE) ? 'Pending' : '']);
  q.getRange(start, 7, n, 2).setNumberFormat('@');                 // keep link and date text exactly as typed
  q.getRange(start, 1, n, MAIL_Q_HEAD.length).setValues(rows);
  q.getRange(start, 1, n, 1).setNumberFormat('dd-mmm-yyyy hh:mm:ss');
  q.getRange(start, 14, n, 2).setNumberFormat('dd-mmm-yyyy hh:mm');
  try { SpreadsheetApp.getActiveSpreadsheet().setActiveSheet(p.sheet); } catch (e) {}   // stay on the sheet you were using
  const ui = SpreadsheetApp.getUi();
  if (isSender_()) {
    let sent = 0, failed = 0;
    for (let k = 0; k < 4; k++) { const r = processQueue_(150); sent += r.sent; failed += r.failed; if (sent + failed >= n || (!r.sent && !r.failed)) break; }
    ui.alert(type + ' mail', sent + ' mail(s) sent' + (failed ? ', ' + failed + ' FAILED (see the "Mail Queue" sheet)' : '') + '.', ui.ButtonSet.OK);
  } else {
    ui.alert(type + ' mail', n + ' mail(s) queued.\n\nThey will be sent from ' + MAIL_FROM + ' within about 1 minute.\nCheck the "Status" column in the "Mail Queue" sheet (Pending > Sent).\n\nIf they stay Pending, ' + MAIL_FROM + ' has to do Korlance > Mail setup once.', ui.ButtonSet.OK);
  }
}
/* the 1-minute trigger: only does something when it runs as MAIL_FROM */
function processMailQueue() {
  let me = ''; try { me = Session.getEffectiveUser().getEmail(); } catch (e) {}
  if (me && me.toLowerCase() !== MAIL_FROM.toLowerCase()) return;
  try { processReminders_(); } catch (e) {}
  processQueue_(40);
}
/* Round 2 reminders: looks at every SENT Round 2 invite that has an interview time and queues the 1-day / 1-hour reminder when it is due */
function processReminders_() {
  if (!REMINDER_1_DAY && !REMINDER_1_HOUR) return;
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MAIL_Q);
  if (!sh || sh.getLastRow() < 2) return;
  const sl = LockService.getScriptLock(); if (!sl.tryLock(3000)) return;
  try {
    const vals = sh.getRange(2, 1, sh.getLastRow() - 1, MAIL_Q_HEAD.length).getValues(), now = Date.now();
    const kinds = [{ on: REMINDER_1_DAY, min: 1440, col: 16, type: T_REM_D }, { on: REMINDER_1_HOUR, min: 60, col: 17, type: T_REM_H }];
    vals.forEach((r, i) => {
      if (r[5] !== T_R2 || r[9] !== 'Sent' || !(r[14] instanceof Date)) return;
      const st = r[14].getTime(), invited = r[0] instanceof Date ? r[0].getTime() : 0;
      kinds.forEach(k => {
        if (!k.on || r[k.col - 1] !== '') return;
        const fireAt = st - k.min * 60000, cell = sh.getRange(i + 2, k.col);
        if (now >= st) { cell.setValue('Skipped (interview time passed)'); return; }
        if (fireAt < invited) { cell.setValue('Not needed (invited too late)'); return; }
        if (now < fireAt) return;                                  // not due yet
        try {
          queueOne_(k.type, { id: String(r[1]), name: String(r[2]), email: String(r[3]), domain: String(r[4]) }, String(r[6]), Utilities.formatDate(r[14], 'Asia/Kolkata', 'dd MMM yyyy, hh:mm a'), '');
          cell.setValue('Queued ' + Utilities.formatDate(new Date(), 'Asia/Kolkata', 'dd-MMM HH:mm'));
        } catch (e) { cell.setValue('Failed: ' + String(e).slice(0, 100)); }
      });
    });
  } finally { sl.releaseLock(); }
}
/* Google Calendar event with the student as guest (created by MAIL_FROM's trigger, so MAIL_FROM is the organizer) */
function calInvite_(s, link, start) {
  const end = new Date(start.getTime() + ROUND2_DURATION_MIN * 60000);
  const ev = CalendarApp.getDefaultCalendar().createEvent('Korlance Test Camp - Round 2 (' + s.name + ')', start, end, {
    description: 'Korlance Test Camp - Round 2\nDomain: ' + s.domain + '\nRegistration ID: ' + s.id + '\nGoogle Meet: ' + link + '\n\nPlease join 5 minutes early from a laptop/desktop with camera and microphone.',
    location: link, guests: s.email, sendInvites: true });
  try { ev.setGuestsCanInviteOthers(false); ev.setGuestsCanSeeGuests(false); } catch (e) {}
  return 'Created';
}
/* "Mailed List" sheet: full details of every student a Shortlisted / Round 2 / reminder / re-entry mail was sent to */
function appendMailed_(items) {
  if (!items.length) return;
  const ss = SpreadsheetApp.getActiveSpreadsheet(), st = ss.getSheetByName('Students'), info = {};
  if (st && st.getLastRow() > 1) st.getRange(2, 1, st.getLastRow() - 1, HEADERS.length).getValues().forEach(v => { info[v[0]] = v; });
  const head = ['Mailed At', 'Mail Type', 'Reg ID', 'Name', 'College', 'Department', 'Register No', 'Domain', 'Email', 'Mobile', 'Total Score', 'Max Score', 'Meet Link', 'Round 2 Date & Time', 'Calendar Invite'];
  const ms = sheet_(MAILED_SHEET, head);
  const rows = items.map(it => { const r = it.r, v = info[r[1]] || [];
    return [it.at, r[5], r[1], r[2], v[3] || '', v[4] || '', String(v[5] || ''), r[4], r[3], String(v[8] || ''), v[17] === undefined ? '' : v[17], v[18] === undefined ? '' : v[18], String(r[6] || ''), String(r[7] || ''), it.cal || '']; });
  const start = ms.getLastRow() + 1;
  ms.getRange(start, 6, rows.length, 5).setNumberFormat('@');
  ms.getRange(start, 13, rows.length, 2).setNumberFormat('@');
  ms.getRange(start, 1, rows.length, head.length).setValues(rows);
  ms.getRange(start, 1, rows.length, 1).setNumberFormat('dd-mmm-yyyy hh:mm:ss');
}
function processQueue_(max) {
  const res = { sent: 0, failed: 0 }, sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MAIL_Q);
  if (!sh || sh.getLastRow() < 2) return res;
  const lock = LockService.getDocumentLock();          // separate from the student-submission lock, so tests are never blocked
  if (!lock.tryLock(5000)) return res;
  try {
    const n = sh.getLastRow() - 1, vals = sh.getRange(2, 1, n, MAIL_Q_HEAD.length).getValues(), now = new Date(), mailed = [];
    let left = effLeft_(), done = 0;
    for (let i = 0; i < n && done < max && left > 0; i++) {
      const r = vals[i]; if (r[9] !== 'Pending') continue;
      if (r[13] instanceof Date && r[13] > now) continue;       // delayed mail (e.g. auto-shortlist after 1 hour)
      const s ={ id: String(r[1]), name: String(r[2]), email: String(r[3]), domain: String(r[4]) };
      let att = null;
      if (r[5] === T_DONE && r[12]) { try { att = DriveApp.getFileById(String(r[12])).getBlob(); } catch (e) {} }
      const m = r[5] === T_R2 ? round2Mail_(s, String(r[6]), String(r[7]))
        : r[5] === T_DONE ? doneMail_(s.name, s.domain, s.id, String(r[7]), !!att)
        : r[5] === T_RE ? reentryMail_(s, String(r[7]))
        : r[5] === T_REM_D ? reminderMail_(s, String(r[6]), String(r[7]), false)
        : r[5] === T_REM_H ? reminderMail_(s, String(r[6]), String(r[7]), true)
        : shortlistedMail_(s);
      let status = 'Sent', err = '';
      try {
        const o = { to: s.email, subject: m.subject, body: m.text, htmlBody: m.html, name: MAIL_NAME, replyTo: MAIL_REPLY_TO };
        if (att) o.attachments = [att];
        MailApp.sendEmail(o); res.sent++; left--;
        if (r[5] === T_DONE && r[12]) { try { DriveApp.getFileById(String(r[12])).setTrashed(true); } catch (e) {} }   // works if MAIL_FROM owns the file; otherwise stays in the temp folder
      }
      catch (e) { status = 'Failed'; err = String(e); res.failed++; }
      sh.getRange(i + 2, 10, 1, 3).setValues([[status, new Date(), err]]);
      sh.getRange(i + 2, 11).setNumberFormat('dd-mmm-yyyy hh:mm:ss');
      let cal = '';
      if (status === 'Sent' && r[5] === T_R2 && CALENDAR_INVITE && r[14] instanceof Date && r[17] !== 'Created') {
        try { cal = calInvite_(s, String(r[6]), r[14]); } catch (e) { cal = 'Failed: ' + String(e).slice(0, 120); }
        sh.getRange(i + 2, 18).setValue(cal);
      }
      if (status === 'Sent' && r[5] !== T_DONE) mailed.push({ r: r, at: new Date(), cal: cal });
      done++;
    }
    try { saveQuota_(left); appendMailed_(mailed); if (left <= QUOTA_WARN_BELOW) quotaAlert_(left); } catch (e) {}
  } finally { lock.releaseLock(); }
  return res;
}

/* ---------- mail templates ---------- */
function mailFrame_(inner) {
  return '<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;border:1px solid #e5defa;border-radius:12px;overflow:hidden">' +
    '<div style="background:#2a0a6b;color:#fff;padding:18px 22px;font-size:18px;font-weight:bold">Korlance Test Camp</div>' +
    '<div style="padding:22px;color:#1a0b3d;line-height:1.6">' + inner + '<p>Regards,<br>Korlance Team<br><i>Build Today. Lead Tomorrow.</i></p></div></div>';
}
function tr_(k, v) { return '<tr><td style="padding:6px 14px 6px 0;color:#6b5f8f">' + k + '</td><td><b>' + v + '</b></td></tr>'; }

function shortlistedMail_(s) {
  const text = 'Hi ' + s.name + ',\n\nCongratulations! Based on your performance in the Korlance Test Camp assessment, you have been SHORTLISTED for the next round.\n\n' +
    'Domain: ' + s.domain + '\nRegistration ID: ' + s.id + '\n\nThe Round 2 details (date, time and Google Meet link) will be sent to you shortly by email. Please keep checking your inbox (and Spam folder).\n\nAll the best!\nKorlance Team\nBuild Today. Lead Tomorrow.';
  const html = mailFrame_('<p>Hi <b>' + esc_(s.name) + '</b>,</p><p><b>Congratulations!</b> Based on your performance in the Korlance Test Camp assessment, you have been <b>shortlisted</b> for the next round.</p>' +
    '<table style="border-collapse:collapse;font-size:14px;margin:12px 0">' + tr_('Domain', esc_(s.domain)) + tr_('Registration ID', esc_(s.id)) + '</table>' +
    '<p>The <b>Round 2 details</b> (date, time and Google Meet link) will be sent to you shortly by email. Please keep checking your inbox (and Spam folder).</p><p>All the best!</p>');
  return { subject: 'Congratulations! You are shortlisted - Korlance Test Camp', text: text, html: html };
}
function reentryMail_(s, extra) {
  const x = Number(extra) || 0, url = TEST_SITE_URL;
  const text = 'Hi ' + s.name + ',\n\nThe Korlance team has ALLOWED you to re-enter your test.\n\nRegistration ID: ' + s.id + '\n' + (x ? 'Extra time given: ' + x + ' minutes\n' : '') +
    '\nPlease:\n1) Close the test on any other window / device.\n2) Open the test link' + (url ? ' (' + url + ')' : ' you used earlier') + ' and click "Re-enter here".\n3) Type the SAME email and mobile number you registered with.\n\nUse a laptop/desktop with a stable internet connection.\n\nAll the best!\nKorlance Team\nBuild Today. Lead Tomorrow.';
  const html = mailFrame_('<p>Hi <b>' + esc_(s.name) + '</b>,</p><p>The Korlance team has <b>allowed you to re-enter</b> your test.</p>' +
    '<table style="border-collapse:collapse;font-size:14px;margin:12px 0">' + tr_('Registration ID', esc_(s.id)) + (x ? tr_('Extra time', x + ' minutes') : '') + '</table>' +
    '<p><b>Please:</b></p><ol><li>Close the test on any other window / device.</li><li>Open the test link' + (url ? ' (<a href="' + esc_(url) + '">' + esc_(url) + '</a>)' : ' you used earlier') + ' and click <b>Re-enter here</b>.</li><li>Type the <b>same email and mobile number</b> you registered with.</li></ol>' +
    '<p>Use a laptop/desktop with a stable internet connection.</p><p>All the best!</p>');
  return { subject: 'Re-entry allowed - Korlance Test Camp (' + s.id + ')', text: text, html: html };
}
function round2Mail_(s, link, when) {
  const text = 'Hi ' + s.name + ',\n\nYou are invited to ROUND 2 of the Korlance Test Camp.\n\nDomain: ' + s.domain + '\nRegistration ID: ' + s.id + '\n' + (when ? 'Date & Time: ' + when + ' (IST)\n' : '') +
    'Google Meet link: ' + link + '\n\nPlease join 5 minutes before the start time, from a laptop/desktop with a stable internet connection, working camera and microphone.\n\nAll the best!\nKorlance Team\nBuild Today. Lead Tomorrow.';
  const html = mailFrame_('<p>Hi <b>' + esc_(s.name) + '</b>,</p><p>You are invited to <b>Round 2</b> of the Korlance Test Camp.</p>' +
    '<table style="border-collapse:collapse;font-size:14px;margin:12px 0">' + tr_('Domain', esc_(s.domain)) + tr_('Registration ID', esc_(s.id)) + (when ? tr_('Date &amp; Time', esc_(when) + ' (IST)') : '') + '</table>' +
    '<p style="margin:18px 0"><a href="' + esc_(link) + '" style="background:#5b0fd1;color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:bold;display:inline-block">Join Google Meet</a></p>' +
    '<p style="font-size:13px;color:#6b5f8f">Or open this link: <a href="' + esc_(link) + '">' + esc_(link) + '</a></p>' +
    '<p>Please join <b>5 minutes before</b> the start time, from a laptop/desktop with a stable internet connection, working camera and microphone.</p><p>All the best!</p>');
  return { subject: 'Round 2 Invitation - Korlance Test Camp (Google Meet)', text: text, html: html };
}

function reminderMail_(s, link, when, hour) {
  const lab = hour ? 'in about 1 hour' : 'tomorrow';
  const text = 'Hi ' + s.name + ',\n\nReminder: your ROUND 2 interview of the Korlance Test Camp is ' + lab + '.\n\nDomain: ' + s.domain + '\nRegistration ID: ' + s.id + '\nDate & Time: ' + when + ' (IST)\nGoogle Meet link: ' + link +
    '\n\nPlease join 5 minutes before the start time, from a laptop/desktop with a stable internet connection, working camera and microphone.\n\nAll the best!\nKorlance Team\nBuild Today. Lead Tomorrow.';
  const html = mailFrame_('<p>Hi <b>' + esc_(s.name) + '</b>,</p><p><b>Reminder:</b> your <b>Round 2</b> interview of the Korlance Test Camp is <b>' + lab + '</b>.</p>' +
    '<table style="border-collapse:collapse;font-size:14px;margin:12px 0">' + tr_('Domain', esc_(s.domain)) + tr_('Registration ID', esc_(s.id)) + tr_('Date &amp; Time', esc_(when) + ' (IST)') + '</table>' +
    '<p style="margin:18px 0"><a href="' + esc_(link) + '" style="background:#5b0fd1;color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:bold;display:inline-block">Join Google Meet</a></p>' +
    '<p>Please join <b>5 minutes before</b> the start time, from a laptop/desktop with a stable internet connection, working camera and microphone.</p><p>All the best!</p>');
  return { subject: (hour ? 'Starts in 1 hour' : 'Tomorrow') + ': Round 2 Interview - Korlance Test Camp', text: text, html: html };
}

/* ---------- menu actions ---------- */
function sendShortlistedMail() {
  const title = 'Send Shortlisted mail', p = prepareMail_(title); if (!p) return;
  if (!dupGuard_(title, T_SHORT, p)) return;
  if (!confirmMail_(title, 'Shortlisted', T_SHORT, p, '')) return;
  queueMails_(T_SHORT, p, {});
}
function sendRound2Invite() {
  const ui = SpreadsheetApp.getUi(), title = 'Send Round 2 invitation', p = prepareMail_(title); if (!p) return;
  const a = ui.prompt(title, 'Paste the Google Meet link (e.g. https://meet.google.com/abc-defg-hij):', ui.ButtonSet.OK_CANCEL);
  if (a.getSelectedButton() !== ui.Button.OK) return;
  const link = a.getResponseText().trim();
  if (!/^https:\/\/\S+$/.test(link)) { ui.alert(title, 'That is not a valid link. It must start with https://', ui.ButtonSet.OK); return; }
  const b = ui.prompt(title, 'FIRST student\'s Round 2 date & time (IST), format: dd-mm-yyyy hh:mm (24-hour)\ne.g. 20-11-2026 10:30\n\nLeave empty = no timing in the mail (same for everyone):', ui.ButtonSet.OK_CANCEL);
  if (b.getSelectedButton() !== ui.Button.OK) return;
  const startTxt = b.getResponseText().trim();
  let gap = 0, slots = [];
  if (startTxt) {
    let start;
    try { start = Utilities.parseDate(startTxt, 'Asia/Kolkata', 'dd-MM-yyyy HH:mm'); } catch (e) { start = null; }
    if (!start || isNaN(start.getTime())) { ui.alert(title, 'Date & time not understood. Use dd-mm-yyyy hh:mm, e.g. 20-11-2026 10:30', ui.ButtonSet.OK); return; }
    const c = ui.prompt(title, 'Gap between students in MINUTES (e.g. 20).\nStudent 1 = start time, student 2 = start + gap, and so on:', ui.ButtonSet.OK_CANCEL);
    if (c.getSelectedButton() !== ui.Button.OK) return;
    gap = parseInt(c.getResponseText().trim() || '20', 10);
    if (isNaN(gap) || gap < 0 || gap > 600) { ui.alert(title, 'Gap must be a number of minutes (0 to 600).', ui.ButtonSet.OK); return; }
    if (start.getTime() < Date.now()) { ui.alert(title, 'That date & time is already in the past.', ui.ButtonSet.OK); return; }
    if (!dupGuard_(title, T_R2, p)) return;
    p.list.forEach((s, k) => { s.whenDate = new Date(start.getTime() + k * gap * 60000); s.when = Utilities.formatDate(s.whenDate, 'Asia/Kolkata', 'dd MMM yyyy, hh:mm a'); });
  } else if (!dupGuard_(title, T_R2, p)) return;
  let extra ='Meet link: ' + link + (/^https:\/\/meet\.google\.com\//.test(link) ? '' : '\n(Note: this is not a meet.google.com link)');
  if (startTxt) extra += '\n\nAlso: ' + (CALENDAR_INVITE ? 'Google Calendar invite' : '(no calendar invite)') + (REMINDER_1_DAY ? ' + 1-day reminder' : '') + (REMINDER_1_HOUR ? ' + 1-hour reminder' : '') + '.\n\nTiming (IST), ' + gap + ' min gap:\n' + p.list.slice(0, 15).map(s => s.name + '  -  ' + s.when).join('\n') + (p.list.length > 15 ? '\n... +' + (p.list.length - 15) + ' more' : '');
  if (!confirmMail_(title, 'Round 2 invitation', T_R2, p, extra)) return;
  queueMails_(T_R2, p, { link: link });
}
