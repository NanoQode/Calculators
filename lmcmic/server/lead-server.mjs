// lmcmic.ca lead endpoint.
//
//   POST /api/lead     investor intake → stored, emailed to the deal desk,
//                      answered with the redirect to the secure application
//   GET  /api/health   transport status (no lead data)
//
// The record comes first: every enquiry is appended to leads.jsonl before any
// attempt to email it, so a relay outage loses nothing. Email delivery runs
// from an outbox and is retried until it succeeds or a day has passed.
//
// No dependencies — Node 18+ (global fetch). Configuration by environment:
//   PORT                 default 3310 (nginx proxies /api/ here)
//   LEAD_DATA_DIR        default /var/lib/lmcmic
//   LEAD_NOTIFY_TO       default deals@lendmaxcapital.ca
//   LEAD_REDIRECT_URL    default https://app.lendmaxcapital.ca/investor-start
//   LEAD_FROM            sender for API transports, e.g. "lmcmic.ca <leads@lmcmic.ca>"
//   RESEND_API_KEY | POSTMARK_TOKEN | SENDGRID_API_KEY   preferred transports
//   FORMSUBMIT_ENABLED   default "1": HTTPS relay through formsubmit.co, used
//                        when no API key is set. Needs a one-time "Activate
//                        form" click in the LEAD_NOTIFY_TO inbox.
//
// Google Cloud Fraud Defense (reCAPTCHA score key) on the forms:
//   FRAUD_DEFENSE_SITE_KEY     the public key the forms use (set in the systemd unit)
//   FRAUD_DEFENSE_ACTION       default "contact_form"; must match the token's action
//   FRAUD_DEFENSE_PROJECT_ID + FRAUD_DEFENSE_API_KEY   Google Cloud project that owns
//                        the key, and an API key restricted to the reCAPTCHA
//                        Enterprise API: tokens are checked with assessments.create
//   RECAPTCHA_SECRET_KEY       alternative: the key's legacy secret (siteverify)
//   FRAUD_DEFENSE_REVIEW_BELOW default 0.5: emailed with a [Review] subject tag
//   FRAUD_DEFENSE_HOLD_BELOW   default 0.2: held, not emailed one by one; held
//                        enquiries go to the deal desk once a day as one digest
// With neither credential set, nothing is held: tokens are passed through
// unchecked and every email says Fraud Defense is not verifying yet. If Google
// cannot be reached, the lead is emailed as usual (a real investor is never
// lost to an outage) and marked "not verified".

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const PORT = Number(process.env.PORT || 3310);
const DATA = process.env.LEAD_DATA_DIR || '/var/lib/lmcmic';
const NOTIFY_TO = process.env.LEAD_NOTIFY_TO || 'deals@lendmaxcapital.ca';
const REDIRECT = process.env.LEAD_REDIRECT_URL || 'https://app.lendmaxcapital.ca/investor-start';
const FROM = process.env.LEAD_FROM || 'lmcmic.ca investor enquiries <leads@lmcmic.ca>';
const SITE = process.env.LEAD_SITE_ORIGIN || 'https://lmcmic.ca';
const LEADS = path.join(DATA, 'leads.jsonl');
const OUTBOX = path.join(DATA, 'outbox.json');
const HELD = path.join(DATA, 'held.json');

fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });

/* ------------------------------------------------------------ fraud defense */
const FD = {
  siteKey: process.env.FRAUD_DEFENSE_SITE_KEY || '',
  action: process.env.FRAUD_DEFENSE_ACTION || 'contact_form',
  project: process.env.FRAUD_DEFENSE_PROJECT_ID || '',
  apiKey: process.env.FRAUD_DEFENSE_API_KEY || '',
  secret: process.env.RECAPTCHA_SECRET_KEY || '',
  reviewBelow: Number(process.env.FRAUD_DEFENSE_REVIEW_BELOW || 0.5),
  holdBelow: Number(process.env.FRAUD_DEFENSE_HOLD_BELOW || 0.2),
  hostname: new URL(SITE).hostname,
  endpoint: process.env.FRAUD_DEFENSE_ENDPOINT || 'https://recaptchaenterprise.googleapis.com',
  siteverify: process.env.RECAPTCHA_SITEVERIFY_URL || 'https://www.google.com/recaptcha/api/siteverify',
};
FD.method = FD.siteKey && FD.project && FD.apiKey ? 'assessment' : FD.siteKey && FD.secret ? 'siteverify' : 'none';
let fdLast = null;

async function postJson(url, init, ms = 5000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { ...init, signal: ctl.signal });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`${r.status} ${(body.error && body.error.message) || ''}`.trim());
    return body;
  } finally { clearTimeout(timer); }
}

// → { verdict: pass | review | hold, status, score, reasons, detail }
async function assess(token, ip, ua, clientError) {
  if (FD.method === 'none') return { verdict: 'pass', status: 'not_configured', detail: token ? 'token received, not checked (server credential not set)' : `no token${clientError ? ` (${clientError})` : ''}` };
  if (!token) return { verdict: 'hold', status: 'no_token', detail: `no token${clientError ? ` (${clientError})` : ''}` };
  let r;
  try {
    if (FD.method === 'assessment') {
      const a = await postJson(`${FD.endpoint}/v1/projects/${encodeURIComponent(FD.project)}/assessments?key=${encodeURIComponent(FD.apiKey)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: { token, siteKey: FD.siteKey, expectedAction: FD.action, userIpAddress: ip, userAgent: ua } }) });
      const t = a.tokenProperties || {}, k = a.riskAnalysis || {};
      r = { valid: t.valid === true, invalid: t.invalidReason, action: t.action, hostname: t.hostname, score: Number(k.score), reasons: k.reasons || [], assessment: a.name };
    } else {
      const v = await postJson(FD.siteverify, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ secret: FD.secret, response: token, remoteip: ip }).toString() });
      r = { valid: v.success === true, invalid: (v['error-codes'] || []).join(' '), action: v.action, hostname: v.hostname, score: Number(v.score), reasons: [] };
    }
  } catch (e) {
    return { verdict: 'pass', status: 'error', detail: `not verified: Google unreachable (${e.name === 'AbortError' ? 'no answer in 5 s' : String(e.message || e).slice(0, 120)})` };
  }
  const out = { status: 'assessed', score: Number.isFinite(r.score) ? r.score : null, reasons: r.reasons, assessment: r.assessment };
  if (!r.valid) return { ...out, verdict: 'hold', detail: `invalid token (${r.invalid || 'no reason given'})` };
  if (r.action !== FD.action) return { ...out, verdict: 'hold', detail: `action "${r.action}" is not "${FD.action}"` };
  if (r.hostname && r.hostname !== FD.hostname) return { ...out, verdict: 'hold', detail: `token issued on ${r.hostname}` };
  if (out.score === null) return { ...out, verdict: 'review', detail: 'valid token, no score returned' };
  const verdict = out.score < FD.holdBelow ? 'hold' : out.score < FD.reviewBelow ? 'review' : 'pass';
  return { ...out, verdict, detail: `score ${out.score.toFixed(1)}${r.reasons.length ? ` (${r.reasons.join(', ')})` : ''}` };
}

const fdLine = (f) => !f ? '—' : f.status === 'not_configured' ? `Not verifying yet: ${f.detail}`
  : f.status === 'error' ? f.detail : `${f.verdict === 'pass' ? 'Passed' : f.verdict === 'review' ? 'Review' : 'Held'}: ${f.detail}`;

// Every field the form sends, in the order the email lists them.
const FIELDS = [
  ['full_name', 'Full legal name'], ['email', 'Email'], ['phone', 'Phone'], ['province', 'Province'],
  ['investor_type', 'Investor classification'], ['allocation', 'Planned allocation'],
  ['contact_method', 'Preferred contact method'], ['best_time', 'Best time to contact'],
  ['best_days', 'Best days'], ['timezone', 'Investor time zone'], ['message', 'Questions / message'],
  ['consent', 'Consent to contact & OM'],
  ['form_id', 'Form'], ['page_url', 'Submitted from'], ['page_title', 'Page title'],
  ['landing_page', 'First landing page'], ['referrer', 'Referrer'],
  ['utm_source', 'utm_source'], ['utm_medium', 'utm_medium'], ['utm_campaign', 'utm_campaign'],
  ['utm_term', 'utm_term'], ['utm_content', 'utm_content'], ['gclid', 'gclid'], ['fbclid', 'fbclid'],
  ['msclkid', 'msclkid'], ['started_at', 'Form opened at'],
];
const REQUIRED = ['full_name', 'email', 'phone', 'province', 'investor_type', 'allocation', 'best_time', 'consent'];
const MAXLEN = { message: 2000, page_url: 1000, landing_page: 1000, referrer: 1000 };

/* ------------------------------------------------------------ rate limiting */
const hits = new Map();
function allowed(ip, max = 8, windowMs = 15 * 60_000) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => t > now - windowMs);
  list.push(now);
  hits.set(ip, list);
  return list.length <= max;
}
setInterval(() => { const cut = Date.now() - 15 * 60_000; for (const [k, v] of hits) { const kept = v.filter((t) => t > cut); kept.length ? hits.set(k, kept) : hits.delete(k); } }, 60_000).unref();

/* ------------------------------------------------------------ validation */
function clean(v, max = 300) {
  return String(v ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
}

function validate(body) {
  const lead = {};
  for (const [k] of FIELDS) lead[k] = clean(body[k], MAXLEN[k] || 300);
  const missing = REQUIRED.filter((k) => !lead[k]);
  if (missing.length) return { error: `Please complete: ${missing.map((k) => FIELDS.find((f) => f[0] === k)[1]).join(', ')}.` };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(lead.email)) return { error: 'Please enter a valid email address.' };
  if ((lead.phone.match(/\d/g) || []).length < 7) return { error: 'Please enter a valid phone number.' };
  if (lead.consent !== 'yes') return { error: 'Please confirm the consent statement.' };
  return { lead };
}

/* ------------------------------------------------------------ email */
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const tableHtml = (rows) => `<table cellpadding="6" style="border-collapse:collapse;border:1px solid #e2e8f0">${rows.map(([k, v]) => `<tr><th align="left" style="background:#eff4ff;border:1px solid #e2e8f0;white-space:nowrap">${esc(k)}</th><td style="border:1px solid #e2e8f0">${esc(v)}</td></tr>`).join('')}</table>`;

// m.table is the same content as label → value pairs, for relays that lay out their own table.
function compose(rec) {
  const l = rec.lead;
  const tag = rec.fd && rec.fd.verdict === 'review' ? `[Review: Fraud Defense ${rec.fd.detail}] ` : '';
  const subject = `${tag}New investor enquiry: ${l.full_name} · ${l.allocation} · ${l.province} · call ${l.best_time}`;
  const rows = [['Reference', rec.id], ['Received', `${rec.received_local} (Toronto)`], ...FIELDS.map(([k, label]) => [label, l[k] || '—']),
    ['IP address', rec.ip], ['Browser', rec.user_agent], ['Fraud Defense', fdLine(rec.fd)]];
  const text = [subject, '', ...rows.map(([k, v]) => `${k}: ${v}`), '',
    `The investor was sent on to ${REDIRECT} to complete the secure application.`].join('\n');
  const html = `<div style="font:14px/1.5 Arial,sans-serif;color:#0b1c30"><h2 style="font:600 18px Georgia,serif;margin:0 0 8px">New investor enquiry — lmcmic.ca</h2>
<p style="margin:0 0 12px"><strong>${esc(l.full_name)}</strong> asked to be contacted by <strong>${esc(l.contact_method || 'phone')}</strong>, best time <strong>${esc(l.best_time)}</strong> (${esc(l.best_days || 'any weekday')}, ${esc(l.timezone || 'time zone not given')}).</p>
${tableHtml(rows)}
<p style="color:#44474c">The investor was redirected to ${esc(REDIRECT)} to complete the secure application.</p></div>`;
  return { subject, text, html, replyTo: l.email, table: Object.fromEntries(rows) };
}

// One email a day listing what Fraud Defense held back, so a real investor caught by it can still be called.
function composeDigest(items) {
  const subject = `lmcmic.ca: ${items.length} enquir${items.length === 1 ? 'y' : 'ies'} held by Fraud Defense as likely spam`;
  const rows = items.slice(0, 100).map((r) => [`${r.id} · ${r.received_local}`,
    `${r.lead.full_name} · ${r.lead.email} · ${r.lead.phone} · ${r.lead.province} · ${r.lead.allocation} — ${fdLine(r.fd)}`]);
  const note = 'These were not emailed one by one because Fraud Defense judged them likely automated. Full records are in /var/lib/lmcmic/leads.jsonl on the server. If one is a real investor, reply to them directly.';
  const text = [subject, '', ...rows.map(([k, v]) => `${k}: ${v}`), '', note].join('\n');
  const html = `<div style="font:14px/1.5 Arial,sans-serif;color:#0b1c30"><h2 style="font:600 18px Georgia,serif;margin:0 0 8px">${esc(subject)}</h2>${tableHtml(rows)}<p style="color:#44474c">${esc(note)}</p></div>`;
  return { subject, text, html, replyTo: undefined, table: { ...Object.fromEntries(rows), Note: note } };
}

async function viaResend(m) {
  const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: FROM, to: [NOTIFY_TO], reply_to: m.replyTo, subject: m.subject, text: m.text, html: m.html }) });
  if (!r.ok) throw new Error(`resend ${r.status} ${await r.text()}`);
  return 'resend';
}
async function viaPostmark(m) {
  const r = await fetch('https://api.postmarkapp.com/email', { method: 'POST', headers: { 'X-Postmark-Server-Token': process.env.POSTMARK_TOKEN, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ From: FROM, To: NOTIFY_TO, ReplyTo: m.replyTo, Subject: m.subject, TextBody: m.text, HtmlBody: m.html, MessageStream: 'outbound' }) });
  if (!r.ok) throw new Error(`postmark ${r.status} ${await r.text()}`);
  return 'postmark';
}
async function viaSendgrid(m) {
  const fromEmail = (FROM.match(/<([^>]+)>/) || [, FROM])[1];
  const r = await fetch('https://api.sendgrid.com/v3/mail/send', { method: 'POST', headers: { Authorization: `Bearer ${process.env.SENDGRID_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ personalizations: [{ to: [{ email: NOTIFY_TO }] }], from: { email: fromEmail, name: 'lmcmic.ca' }, reply_to: m.replyTo ? { email: m.replyTo } : undefined,
      subject: m.subject, content: [{ type: 'text/plain', value: m.text }, { type: 'text/html', value: m.html }] }) });
  if (!r.ok) throw new Error(`sendgrid ${r.status} ${await r.text()}`);
  return 'sendgrid';
}
async function viaFormSubmit(m) {
  // FormSubmit lays the fields out as its own table; keys become row labels.
  const payload = { _subject: m.subject, _template: 'table', _captcha: 'false', ...(m.replyTo ? { _replyto: m.replyTo } : {}), ...m.table };
  const r = await fetch(`https://formsubmit.co/ajax/${encodeURIComponent(NOTIFY_TO)}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', Origin: SITE, Referer: `${SITE}/contact/` }, body: JSON.stringify(payload) });
  const body = await r.json().catch(() => ({}));
  if (!r.ok || String(body.success) !== 'true') throw new Error(`formsubmit ${r.status} ${body.message || ''}`.trim());
  return 'formsubmit';
}

function transport() {
  if (process.env.RESEND_API_KEY) return ['resend', viaResend];
  if (process.env.POSTMARK_TOKEN) return ['postmark', viaPostmark];
  if (process.env.SENDGRID_API_KEY) return ['sendgrid', viaSendgrid];
  if (process.env.FORMSUBMIT_ENABLED !== '0') return ['formsubmit', viaFormSubmit];
  return ['none', null];
}

/* ------------------------------------------------------------ outbox */
const readOutbox = () => { try { return JSON.parse(fs.readFileSync(OUTBOX, 'utf8')); } catch { return []; } };
const writeOutbox = (q) => { fs.writeFileSync(OUTBOX + '.tmp', JSON.stringify(q, null, 1), { mode: 0o600 }); fs.renameSync(OUTBOX + '.tmp', OUTBOX); };
let lastDelivery = null;

async function deliver(rec, message = compose(rec)) {
  const [, fn] = transport();
  if (!fn) throw new Error('no email transport configured');
  const used = await fn(message);
  lastDelivery = { at: new Date().toISOString(), via: used, ok: true };
  return used;
}

/* ------------------------------------------------------------ held digest */
const readHeld = () => { try { return JSON.parse(fs.readFileSync(HELD, 'utf8')); } catch { return { last_sent: null, items: [] }; } };
const writeHeld = (h) => { fs.writeFileSync(HELD + '.tmp', JSON.stringify(h, null, 1), { mode: 0o600 }); fs.renameSync(HELD + '.tmp', HELD); };

async function sendHeldDigest(force = false) {
  const h = readHeld();
  if (!h.items.length) return;
  if (!force && h.last_sent && Date.now() - Date.parse(h.last_sent) < 24 * 3600_000) return;
  await deliver(null, composeDigest(h.items));
  log('held digest emailed:', h.items.length, 'enquiries');
  writeHeld({ last_sent: new Date().toISOString(), items: [] });
}
setInterval(() => sendHeldDigest().catch((e) => log('held digest error', e.message)), 60 * 60_000).unref();

async function flushOutbox() {
  const q = readOutbox();
  if (!q.length) return;
  const keep = [];
  for (const item of q) {
    try {
      await deliver(item.rec);
      log('delivered', item.rec.id, 'after', item.attempts, 'retries');
    } catch (e) {
      item.attempts += 1; item.last_error = String(e.message || e);
      lastDelivery = { at: new Date().toISOString(), ok: false, error: item.last_error };
      if (Date.now() - Date.parse(item.rec.received_at) < 24 * 3600_000) keep.push(item);
      else log('gave up emailing', item.rec.id, '— still in leads.jsonl');
    }
  }
  writeOutbox(keep);
}
setInterval(() => flushOutbox().catch((e) => log('outbox error', e.message)), 5 * 60_000).unref();

/* ------------------------------------------------------------ http */
const log = (...a) => console.log(new Date().toISOString(), ...a);

function send(res, status, obj, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(obj));
}

function readBody(req, limit = 32_768) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && url.pathname === '/api/health') {
    return send(res, 200, { ok: true, transport: transport()[0], notify: NOTIFY_TO.replace(/^(.).*(@.*)$/, '$1***$2'), queued: readOutbox().length, lastDelivery,
      fraudDefense: { method: FD.method, siteKey: Boolean(FD.siteKey), action: FD.action, reviewBelow: FD.reviewBelow, holdBelow: FD.holdBelow, held: readHeld().items.length, last: fdLast } });
  }
  if (url.pathname !== '/api/lead') return send(res, 404, { ok: false, error: 'Not found' });
  if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'Method not allowed' }, { Allow: 'POST' });

  const ip = String(req.headers['x-real-ip'] || req.socket.remoteAddress || '');
  const wantsJson = String(req.headers.accept || '').includes('application/json');
  if (!allowed(ip)) return send(res, 429, { ok: false, error: 'Too many submissions from this connection. Please call us instead.' });

  let body = {};
  try {
    const raw = await readBody(req);
    body = String(req.headers['content-type'] || '').includes('application/json') ? JSON.parse(raw || '{}') : Object.fromEntries(new URLSearchParams(raw));
  } catch (e) {
    return send(res, e.status || 400, { ok: false, error: 'The form could not be read. Please try again.' });
  }

  // Bots: the honeypot is filled, or the form was submitted implausibly fast.
  const started = Date.parse(body.started_at || '');
  if (clean(body.company_website) || (started && Date.now() - started < 2500)) {
    log('dropped probable bot', ip);
    return wantsJson ? send(res, 200, { ok: true, redirect: REDIRECT }) : (res.writeHead(303, { Location: REDIRECT }), res.end());
  }

  const { lead, error } = validate(body);
  if (error) return wantsJson ? send(res, 422, { ok: false, error }) : (res.writeHead(303, { Location: `${SITE}/contact/?error=1#intake` }), res.end());

  const now = new Date();
  const rec = {
    id: `LMC-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
    received_at: now.toISOString(),
    received_local: now.toLocaleString('en-CA', { timeZone: 'America/Toronto', dateStyle: 'medium', timeStyle: 'short' }),
    ip, user_agent: clean(req.headers['user-agent'], 400), lead,
  };
  rec.fd = await assess(clean(body.fd_token, 4000), ip, rec.user_agent, clean(body.fd_error, 80));
  fdLast = { at: rec.received_at, status: rec.fd.status, verdict: rec.fd.verdict, score: rec.fd.score ?? null };
  fs.appendFileSync(LEADS, JSON.stringify(rec) + '\n', { mode: 0o600 });
  log('lead', rec.id, lead.province, lead.allocation, lead.form_id, `fd=${rec.fd.verdict}/${rec.fd.status}`, rec.fd.score ?? '');

  // Held: kept on file and listed in the daily digest. The visitor sees the
  // same success either way, so automated senders learn nothing.
  if (rec.fd.verdict === 'hold') {
    const h = readHeld(); h.items.push(rec); writeHeld(h);
    log('held', rec.id, rec.fd.detail);
    return wantsJson ? send(res, 200, { ok: true, id: rec.id, redirect: REDIRECT }) : (res.writeHead(303, { Location: REDIRECT, 'Cache-Control': 'no-store' }), res.end());
  }

  // Email in the background so the investor is never kept waiting on a relay.
  deliver(rec).then((via) => log('emailed', rec.id, 'via', via)).catch((e) => {
    log('email failed, queued', rec.id, e.message);
    lastDelivery = { at: new Date().toISOString(), ok: false, error: String(e.message) };
    const q = readOutbox(); q.push({ rec, attempts: 0, last_error: String(e.message) }); writeOutbox(q);
  });

  if (wantsJson) return send(res, 200, { ok: true, id: rec.id, redirect: REDIRECT });
  res.writeHead(303, { Location: REDIRECT, 'Cache-Control': 'no-store' });
  res.end();
});

server.listen(PORT, '127.0.0.1', () => log(`lmcmic lead endpoint on 127.0.0.1:${PORT}, transport=${transport()[0]}, notify=${NOTIFY_TO}, fraud-defense=${FD.method}`));
