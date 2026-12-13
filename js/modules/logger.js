// Module: logger
// Interface: log(level,msg,data) + setStatus(text,type,opts) + toast(msg) + setProgress/dismissProgress + groupRun(label)/clearRun — small surface, hides DOM/progress behind calls.
// Depth: hides DOM creation, truncation, timestamps, console mirroring, STT progress dock, per-run grouping behind calls.
import { fa, esc, scrubSecrets } from './format.js';

const VALID_LEVELS = new Set(['info', 'success', 'warn', 'error', 'debug']);
const LVL_BADGE = { info: 'INFO', success: 'OK', warn: 'WARN', error: 'ERR', debug: 'DBG' };
const MAX_FULL_DETAIL = 12000;
const MAX_UI_DETAIL = 4000;

function extractMetrics(data) {
  if (!data || typeof data !== 'object' || Object.prototype.toString.call(data) !== '[object Object]') {
    return [];
  }
  const chips = [];
  if (data.model != null && data.model !== '') chips.push(String(data.model));
  if (data.route != null && data.route !== '') chips.push(String(data.route));
  if (data.status != null && data.status !== '') chips.push(String(data.status));
  if (data.ms != null && data.ms !== '') {
    const n = Number(data.ms);
    chips.push(Number.isFinite(n) ? `${Math.round(n)}ms` : String(data.ms));
  }
  if (data.totalMs != null && data.totalMs !== '') {
    const n = Number(data.totalMs);
    chips.push(Number.isFinite(n) ? `${Math.round(n)}ms` : String(data.totalMs));
  }
  if (data.sizeKB != null && data.sizeKB !== '') {
    const n = Number(data.sizeKB);
    chips.push(Number.isFinite(n) ? `${Number.isInteger(n) ? n : Number(n.toFixed(1))}KB` : String(data.sizeKB));
  }
  if (data.kbps != null && data.kbps !== '') {
    const n = Number(data.kbps);
    chips.push(Number.isFinite(n) ? `${Math.round(n)}kbps` : String(data.kbps));
  }
  if (data.sampleRate != null && data.sampleRate !== '') {
    const n = Number(data.sampleRate);
    chips.push(Number.isFinite(n) ? (n >= 1000 ? `${Number((n / 1000).toFixed(1))}kHz` : `${n}Hz`) : String(data.sampleRate));
  }
  if (data.channels != null && data.channels !== '') chips.push(`${data.channels}ch`);
  const charCount = data.chars != null ? data.chars : data.len;
  if (charCount != null && charCount !== '') chips.push(`${charCount} chars`);
  if (data.strippedCount != null && Number.isFinite(Number(data.strippedCount)) && Number(data.strippedCount) > 0) {
    chips.push(`⏱-${data.strippedCount}`);
  }
  if (data.thoughtLen != null && Number.isFinite(Number(data.thoughtLen)) && Number(data.thoughtLen) > 0) {
    chips.push(`💭${data.thoughtLen}`);
  }
  if (data.finishReason != null && data.finishReason !== '') chips.push(String(data.finishReason));
  return chips;
}

let logBody, statusText, statusDot, toastEl;
let toastTimer = null;

// Per-run groups (ticket/16): groupRun(label) opens run #n with a clickable separator;
// every later log line is tagged data-run=n until the next groupRun/clearRun.
let runSeq = 0;
let currentRun = 0;

let progressEl = null;
let progressBar = null;
let progressLabel = null;
let progressStep = null;
let progressSteps = null;
let progressDismissTimer = null;

// Compact live progress (ticket/compact-live-progress): full chain stored here,
// but only a max-2-pill window (current + next) is rendered into #progress-steps.
let progressChain = [];
let progressIndex = 0;

// Display names for STT engines (ticket/stt-steps-readable, issue #91 T2):
// raw chain ids (e.g. gemini-flash-lite-latest) never reach the progress UI.
const STT_DISPLAY_NAMES = {
  groq: 'Groq',
  'gemini-3.5-flash-lite': 'Flash-Lite 3.5',
  'gemini-3.1-flash-lite': 'Flash-Lite 3.1',
  'gemini-3.6-flash': 'Flash 3.6',
  'gemini-3.8-flash': 'Flash 3.8',
  'gemini-4-hydrogen': 'Gemini 4',
  'gemini-3.5-transcribe': 'Gemini 3.5 Transcribe',
  'gemini-flash-lite-latest': 'Flash-Lite',
  'gemini-flash-latest': 'Flash',
  'groq-whisper-2': 'Groq Whisper 2',
};
function progressEntryLabel(id) {
  if (Object.prototype.hasOwnProperty.call(STT_DISPLAY_NAMES, id)) return STT_DISPLAY_NAMES[id];
  return String(id ?? '').replace(/^gemini-/i, '').replace(/-/g, ' ').trim() || '—';
}
// setProgress labels are built in transcription.js (call shapes frozen) — humanize
// any raw id embedded in the label here so the head row never shows a raw id.
function humanizeLabel(text) {
  let out = String(text ?? '');
  for (const [id, name] of Object.entries(STT_DISPLAY_NAMES).sort((a, b) => b[0].length - a[0].length)) {
    if (id === 'groq') {
      // standalone 'groq' only — never inside 'groq-whisper-2' (handled above by length order)
      out = out.replace(/(?<![-\w])groq(?![-\w])/g, name);
    } else if (out.includes(id)) {
      out = out.split(id).join(name);
    }
  }
  return out;
}
function renderProgressWindow() {
  if (!progressSteps) progressSteps = document.getElementById('progress-steps');
  if (!progressSteps) return;
  progressSteps.innerHTML = '';
  const n = progressChain.length;
  if (!n) return;
  let start = Math.max(0, Math.min(progressIndex, n - 1));
  if (start >= n - 1 && n >= 2) start = n - 2; // last step: show prev + current
  const end = Math.min(start + 2, n);
  for (let idx = start; idx < end; idx++) {
    const li = document.createElement('li');
    li.className = 'chain-step';
    li.dataset.idx = String(idx);
    const rank = document.createElement('span');
    rank.className = 'rank' + (idx > 0 ? ' fallback' : '');
    rank.textContent = fa(idx + 1);
    const label = document.createElement('span');
    label.className = 'step-lbl';
    label.textContent = progressChain[idx].label;
    const icon = document.createElement('span');
    icon.className = 'step-icon';
    icon.setAttribute('aria-hidden', 'true');
    li.append(rank, label, icon);
    progressSteps.appendChild(li);
  }
}

export const Logger = {
  init({ logBodyEl, statusTextEl, statusDotEl, toastEl: t }) {
    logBody = logBodyEl; statusText = statusTextEl; statusDot = statusDotEl; toastEl = t;
    progressEl = document.getElementById('stt-progress');
    progressBar = document.getElementById('progress-bar');
    progressLabel = document.getElementById('progress-label');
    progressStep = document.getElementById('progress-step');
    progressSteps = document.getElementById('progress-steps');
  },
  log(level, msg, data) {
    if (!logBody) return;
    const lvl = VALID_LEVELS.has(level) ? level : 'info';
    const time = new Date().toLocaleTimeString('fa-IR');
    const line = document.createElement('div');
    line.className = 'log-line ' + lvl;
    line.dataset.level = lvl;

    const msgStr = scrubSecrets(String(msg ?? ''));
    const tagMatch = msgStr.match(/^\[([^\]]{1,24})\]\s*([\s\S]+)$/);
    const msgHtml = tagMatch
      ? `<span class="log-tag">${esc(tagMatch[1])}</span><span class="log-msg">${esc(tagMatch[2])}</span>`
      : `<span class="log-msg">${esc(msgStr)}</span>`;

    const chips = extractMetrics(data);
    const metricsHtml = chips.length
      ? `<span class="log-metrics">${chips.map((c) => `<span class="log-metric">${esc(scrubSecrets(c))}</span>`).join('')}</span>`
      : '';

    let fullDetail = '';
    let uiDetail = '';
    if (data !== undefined) {
      let raw = '';
      try {
        raw = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
      } catch {
        raw = String(data);
      }
      if (raw === undefined) raw = String(data);
      raw = scrubSecrets(raw);
      fullDetail = raw.length > MAX_FULL_DETAIL ? raw.slice(0, MAX_FULL_DETAIL) + ' …' : raw;
      uiDetail = fullDetail.length > MAX_UI_DETAIL
        ? fullDetail.slice(0, MAX_UI_DETAIL) + '\n… (ادامه در کپی)'
        : fullDetail;
    }

    const copyBtnHtml = `<button type="button" class="log-row-copy" title="کپی این ردیف" aria-label="کپی این ردیف"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h9"/></svg></button>`;
    const headHtml = `<div class="log-row-head"><span class="log-row-main"><span class="log-time">${esc(time)}</span><span class="log-lvl">${LVL_BADGE[lvl]}</span>${msgHtml}${metricsHtml}</span>${copyBtnHtml}</div>`;
    const detailsHtml = uiDetail
      ? `<details class="log-details"><summary>جزئیات</summary><pre class="log-pre">${esc(uiDetail)}</pre></details>`
      : '';

    line.innerHTML = `${headHtml}${detailsHtml}`;
    line.dataset.rawText = `${time} [${lvl.toUpperCase()}] ${msgStr}${fullDetail ? `\n${fullDetail}` : ''}`;
    if (currentRun) line.dataset.run = String(currentRun);
    logBody.appendChild(line);
    if (logBody.children.length > 300) logBody.removeChild(logBody.firstChild);
    logBody.scrollTop = logBody.scrollHeight;
    const fn = lvl === 'error' ? console.error : lvl === 'warn' ? console.warn : console.log;
    fn(`[${lvl}] ${msgStr}`, fullDetail || '');
  },
  formatLineText(el) {
    if (!el) return '';
    return el.dataset?.rawText || el.textContent?.trim() || '';
  },
  // Open a per-run group: prints a clickable separator (app.js isolates the run on click)
  // and tags all following lines with data-run=n. Labels are code constants — never keys.
  groupRun(label) {
    runSeq += 1;
    currentRun = runSeq;
    const safe = esc(String(label ?? '').slice(0, 80));
    if (logBody) {
      const time = new Date().toLocaleTimeString('fa-IR');
      const sep = document.createElement('div');
      sep.className = 'log-line log-sep';
      sep.dataset.level = 'info';
      sep.dataset.run = String(currentRun);
      sep.tabIndex = 0;
      sep.setAttribute('role', 'button');
      sep.setAttribute('aria-pressed', 'false');
      sep.setAttribute('aria-label', `ایزوله کردن اجرای ${currentRun}`);
      sep.innerHTML = `<span class="log-time">${esc(time)}</span> <b>${safe} #${currentRun}</b> <span class="run-hint">(کلیک: فقط همین اجرا)</span>`;
      logBody.appendChild(sep);
      if (logBody.children.length > 300) logBody.removeChild(logBody.firstChild);
      logBody.scrollTop = logBody.scrollHeight;
    }
    console.log(`[run #${currentRun}] ${label}`);
    return currentRun;
  },
  // End the current run: following lines stay untagged until the next groupRun.
  clearRun() {
    currentRun = 0;
  },
  setStatus(text, type = 'info', opts = null) {
    if (statusText) statusText.textContent = text;
    if (statusDot) {
      const dotCls = type === 'error' ? ' err'
        : type === 'warn' ? ' warn'
        : type === 'rec' ? ' rec'
        : type === 'success' ? ' ok'
        : '';
      statusDot.className = 'dot' + dotCls;
    }
    if (opts?.log === true || type === 'error') {
      const logLvl = type === 'error' ? 'error'
        : type === 'warn' ? 'warn'
        : type === 'success' ? 'success'
        : 'info';
      this.log(logLvl, text);
    }
  },
  toast(msg, ms = 2600, opts = null) {
    if (!toastEl) return;
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
    toastEl.innerHTML = '';
    const span = document.createElement('span');
    span.textContent = String(msg ?? '');
    toastEl.appendChild(span);
    if (opts && opts.actionLabel && typeof opts.onAction === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toast-undo';
      btn.textContent = opts.actionLabel;
      btn.addEventListener('click', () => {
        if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
        toastEl.classList.remove('show');
        try { opts.onAction(); } catch {}
      });
      toastEl.appendChild(btn);
    }
    toastEl.classList.add('show');
    toastTimer = setTimeout(() => {
      toastEl.classList.remove('show');
      toastTimer = null;
    }, ms);
  },
  setProgress({ state, index, total, label, engine }) {
    if (progressDismissTimer) { clearTimeout(progressDismissTimer); progressDismissTimer = null; }
    if (!progressEl) progressEl = document.getElementById('stt-progress');
    if (!progressEl) return;
    if (!progressBar) progressBar = document.getElementById('progress-bar');
    if (!progressLabel) progressLabel = document.getElementById('progress-label');
    if (!progressStep) progressStep = document.getElementById('progress-step');
    if (!progressSteps) progressSteps = document.getElementById('progress-steps');
    progressEl.hidden = false;
    if (progressLabel && label) progressLabel.textContent = humanizeLabel(label);
    if (progressStep && typeof index === 'number' && typeof total === 'number') {
      progressStep.textContent = `قدم ${fa(index + 1)} از ${fa(total)}`;
      if (progressBar) progressBar.style.width = `${Math.round(((index + 1) / total) * 100)}%`;
      if (progressBar) progressBar.parentElement.setAttribute('aria-valuenow', String(Math.round(((index + 1) / total) * 100)));
    }
    if (progressSteps && typeof index === 'number') {
      const hasChain = progressChain.length > 0;
      if (hasChain) {
        progressIndex = Math.max(0, Math.min(index, progressChain.length - 1));
        renderProgressWindow();
      }
      const items = [...progressSteps.children];
      items.forEach((li, i) => {
        li.classList.remove('is-trying', 'is-current', 'is-failed', 'is-done');
        // Compact window: pills carry data-idx; static fallback (no rebuild yet) matches by position.
        const pos = hasChain ? Number(li.dataset.idx ?? -1) : i;
        const cur = hasChain ? progressIndex : index;
        if (!hasChain && pos < cur) li.classList.add('is-failed');
        if (pos !== cur) return;
        if (state === 'failed') li.classList.add('is-failed');
        else if (state === 'done') li.classList.add('is-done');
        else { li.classList.add('is-trying', 'is-current'); }
      });
    }
    // sync dot
    if (state === 'trying' && statusDot) statusDot.className = 'dot warn';
    if (state === 'done' && statusDot) statusDot.className = 'dot';
    if (state === 'failed' && statusDot) statusDot.className = 'dot warn';
  },
  rebuildProgress(chain) {
    if (progressDismissTimer) { clearTimeout(progressDismissTimer); progressDismissTimer = null; }
    if (!progressSteps) progressSteps = document.getElementById('progress-steps');
    if (!progressSteps || !Array.isArray(chain)) return;
    // Store the full chain internally; render only the max-2-pill window
    // (current + next). Full-chain detail stays in log lines only.
    progressChain = chain.map((entry) => {
      const id = typeof entry === 'object' ? entry.id : entry;
      return { id, label: progressEntryLabel(id) };
    });
    progressIndex = 0;
    renderProgressWindow();
  },
  dismissProgress(delay = 0) {
    if (progressDismissTimer) { clearTimeout(progressDismissTimer); progressDismissTimer = null; }
    const el = progressEl || document.getElementById('stt-progress');
    if (!el) return;
    const hide = () => { progressDismissTimer = null; el.hidden = true; };
    if (delay) progressDismissTimer = setTimeout(hide, delay); else hide();
  },
};
