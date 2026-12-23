'use strict';

const vscode = require('vscode');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const TIMEOUT_MS = 30000;
const WARN_AT = 75;
const ERROR_AT = 90;
const ICON = '$(pulse)';
const MUTED = 'color:var(--vscode-descriptionForeground);';

// ---------- i18n ----------

const STRINGS = {
  en: {
    loading: 'Querying Claude usage…',
    statusError: 'Claude: error',
    statusNA: 'Claude: limits n/a',
    weekShort: 'Wk',
    title: 'Claude usage',
    queryFailed: 'Could not query usage.',
    unknownError: 'unknown error',
    stale: '**Outdated:** the last query failed.',
    viewLog: 'View log',
    notAvailable: 'Usage limits are not available for this account.',
    session: 'Session (5h)',
    weekly: 'Weekly',
    byModel: 'By model',
    model: 'Model',
    resets: 'Resets {0} · {1}',
    resetUnknown: 'Reset time unknown',
    now: 'now',
    inDays: 'in {0}d',
    inDaysHours: 'in {0}d {1}h',
    inHours: 'in {0}h',
    inHoursMins: 'in {0}h {1}min',
    inMins: 'in {0} min',
    tomorrow: 'tomorrow {0}',
    justNow: 'just now',
    minsAgo: '{0} min ago',
    hoursAgo: '{0}h ago',
    hoursMinsAgo: '{0}h {1}min ago',
    updated: 'Updated {0}',
    noData: 'No data yet',
    refresh: 'Refresh',
    errTimeout: 'no response after {0}s',
    errSpawn: 'could not start {0}: {1}',
    errExit: 'process exited (code {0}) without responding',
  },
  'pt-br': {
    loading: 'Consultando uso do Claude…',
    statusError: 'Claude: erro',
    statusNA: 'Claude: limites n/d',
    weekShort: 'Sem',
    title: 'Uso do Claude',
    queryFailed: 'Não foi possível consultar o uso.',
    unknownError: 'erro desconhecido',
    stale: '**Desatualizado:** a última consulta falhou.',
    viewLog: 'Ver log',
    notAvailable: 'Limites de uso não disponíveis para esta conta.',
    session: 'Sessão (5h)',
    weekly: 'Semanal',
    byModel: 'Por modelo',
    model: 'Modelo',
    resets: 'Reinicia {0} · {1}',
    resetUnknown: 'Reinício desconhecido',
    now: 'agora',
    inDays: 'em {0}d',
    inDaysHours: 'em {0}d {1}h',
    inHours: 'em {0}h',
    inHoursMins: 'em {0}h {1}min',
    inMins: 'em {0} min',
    tomorrow: 'amanhã {0}',
    justNow: 'agora mesmo',
    minsAgo: 'há {0} min',
    hoursAgo: 'há {0}h',
    hoursMinsAgo: 'há {0}h {1}min',
    updated: 'Atualizado {0}',
    noData: 'Sem dados ainda',
    refresh: 'Atualizar',
    errTimeout: 'sem resposta após {0}s',
    errSpawn: 'falha ao iniciar {0}: {1}',
    errExit: 'processo saiu (código {0}) sem responder',
  },
};

// 'en' | 'pt-br', from the claudeUsage.language setting or VS Code's display language
function lang() {
  const setting = String(vscode.workspace.getConfiguration('claudeUsage').get('language') || 'auto').toLowerCase();
  const l = setting === 'auto' ? String(vscode.env.language || 'en').toLowerCase() : setting;
  return l.startsWith('pt') ? 'pt-br' : 'en';
}

function locale() {
  return lang() === 'pt-br' ? 'pt-BR' : 'en-US';
}

function t(key, ...args) {
  const s = STRINGS[lang()][key] || STRINGS.en[key] || key;
  return s.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)]));
}

// ---------- state ----------

let item;
let log;
let storageDir;
let timer;
let ticker;                 // re-renders the tooltip (relative times) without querying
let inFlight = null;        // promise of the running query (never two at once)
let lastData = null;        // last good result
let lastSuccessAt = null;   // Date
let lastAttemptAt = 0;      // ms
let lastError = null;       // string
let missedTick = false;     // a tick happened while the window was unfocused

function activate(context) {
  log = vscode.window.createOutputChannel('Claude Usage');
  storageDir = context.globalStorageUri.fsPath;
  try { fs.mkdirSync(storageDir, { recursive: true }); } catch (e) { logError('mkdir globalStorage', e); }

  item = vscode.window.createStatusBarItem('claudeUsage.status', vscode.StatusBarAlignment.Right, 100);
  item.name = 'Claude Usage';
  item.command = 'claudeUsage.refresh';
  item.text = '$(sync~spin) Claude';
  item.tooltip = t('loading');
  item.show();

  context.subscriptions.push(
    log,
    item,
    vscode.commands.registerCommand('claudeUsage.refresh', () => refresh('click')),
    vscode.commands.registerCommand('claudeUsage.showLog', () => log.show(true)),
    vscode.window.onDidChangeWindowState(s => {
      if (s.focused && (missedTick || Date.now() - lastAttemptAt >= intervalMs())) {
        refresh('focus');
      }
    }),
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('claudeUsage.refreshMinutes')) startTimer();
      if (e.affectsConfiguration('claudeUsage.language') && !inFlight && (lastData || lastError)) render();
    }),
    { dispose: () => { clearInterval(timer); clearInterval(ticker); } }
  );

  startTimer();
  ticker = setInterval(() => { if (!inFlight && (lastData || lastError)) render(); }, 60000);
  refresh('startup');
}

function deactivate() {
  clearInterval(timer);
  clearInterval(ticker);
}

// ---------- scheduling ----------

function intervalMs() {
  const m = Number(vscode.workspace.getConfiguration('claudeUsage').get('refreshMinutes')) || 5;
  return Math.max(1, m) * 60000;
}

function startTimer() {
  clearInterval(timer);
  timer = setInterval(() => {
    if (vscode.window.state.focused) refresh('timer');
    else missedTick = true;
  }, intervalMs());
}

function refresh(reason) {
  if (inFlight) return inFlight;
  missedTick = false;
  lastAttemptAt = Date.now();
  if (!lastData) item.text = '$(sync~spin) Claude';
  inFlight = queryUsage()
    .then(data => {
      lastData = data;
      lastSuccessAt = new Date();
      lastError = null;
    })
    .catch(err => {
      lastError = (err && err.message) || String(err);
      logError(`query (${reason})`, err);
    })
    .finally(() => {
      inFlight = null;
      render();
    });
  return inFlight;
}

// ---------- binary ----------

function resolveClaude() {
  const ext = vscode.extensions.getExtension('anthropic.claude-code');
  if (ext) {
    const candidates = [
      path.join(ext.extensionPath, 'resources', 'native-binary', 'claude.exe'),
      path.join(ext.extensionPath, 'resources', 'native-binary', 'claude'),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    log.appendLine(`[${ts()}] binary not found in ${ext.extensionPath}; using "claude" from PATH`);
  } else {
    log.appendLine(`[${ts()}] extension anthropic.claude-code not found; using "claude" from PATH`);
  }
  return 'claude';
}

// ---------- query ----------

function queryUsage() {
  return new Promise((resolve, reject) => {
    const exe = resolveClaude();
    let proc;
    try {
      proc = spawn(exe,
        ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
        { cwd: storageDir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      reject(e);
      return;
    }

    let settled = false;
    let buf = '';
    let stderr = '';

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try { proc.stdin.end(); } catch (_) { /* ignore */ }
      // give it a chance to exit on its own; otherwise kill it
      const killer = setTimeout(() => { try { proc.kill(); } catch (_) { /* ignore */ } }, 3000);
      proc.once('exit', () => clearTimeout(killer));
      if (proc.exitCode !== null || proc.signalCode !== null) clearTimeout(killer);
      err ? reject(err) : resolve(value);
    };

    const timeout = setTimeout(() => {
      finish(new Error(t('errTimeout', TIMEOUT_MS / 1000)));
      try { proc.kill(); } catch (_) { /* ignore */ }
    }, TIMEOUT_MS);

    proc.on('error', e => finish(new Error(t('errSpawn', exe, e.message))));
    proc.stderr.on('data', d => { if (stderr.length < 4000) stderr += d; });
    proc.on('exit', code => {
      if (!settled) {
        finish(new Error(t('errExit', code) + (stderr ? `: ${stderr.trim().slice(0, 500)}` : '')));
      }
    });

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', chunk => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch (_) { continue; }
        if (!msg || msg.type !== 'control_response') continue;
        const r = msg.response;
        if (!r || r.request_id !== 'u') continue;
        if (r.subtype && r.subtype !== 'success') {
          finish(new Error(`control_response ${r.subtype}: ${r.error || JSON.stringify(r).slice(0, 300)}`));
        } else {
          finish(null, parseUsage(r.response));
        }
        return;
      }
    });
    proc.stdin.on('error', () => { /* process may close early; handled on exit */ });

    proc.stdin.write(JSON.stringify({
      type: 'control_request',
      request_id: 'u',
      request: { subtype: 'get_usage', skip_behaviors: true },
    }) + '\n');
  });
}

function num(v) {
  return typeof v === 'number' && isFinite(v) ? v : null;
}

function date(v) {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const d = new Date(v);
  return isNaN(d.getTime()) ? null : d;
}

function window_(w) {
  if (!w || typeof w !== 'object') return null;
  const u = num(w.utilization);
  if (u === null) return null;
  return { utilization: u, resetsAt: date(w.resets_at) };
}

// The interface is experimental: every field may be missing or null.
function parseUsage(resp) {
  const r = resp && typeof resp === 'object' ? resp : {};
  const rl = r.rate_limits && typeof r.rate_limits === 'object' ? r.rate_limits : {};
  const models = Array.isArray(rl.model_scoped) ? rl.model_scoped : [];
  return {
    available: r.rate_limits_available !== false,
    plan: typeof r.subscription_type === 'string' ? r.subscription_type : null,
    fiveHour: window_(rl.five_hour),
    sevenDay: window_(rl.seven_day),
    models: models
      .filter(m => m && typeof m === 'object')
      .map(m => ({
        name: typeof m.display_name === 'string' && m.display_name ? m.display_name : null,
        utilization: num(m.utilization),
        resetsAt: date(m.resets_at),
      })),
  };
}

// ---------- UI ----------

function pct(w) {
  return w ? `${Math.round(w.utilization)}%` : '--';
}

function render() {
  const stale = !!lastError;

  if (!lastData) {
    item.text = `$(warning) ${t('statusError')}`;
    item.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
    const md = newMd();
    md.appendMarkdown(`**${t('title')}**\n\n$(warning) ${t('queryFailed')}\n\n`);
    md.appendMarkdown(muted(esc(lastError || t('unknownError'))) + '\n\n---\n\n');
    md.appendMarkdown(footer());
    item.tooltip = md;
    return;
  }

  const d = lastData;
  const text = d.available
    ? `5h ${pct(d.fiveHour)} · ${t('weekShort')} ${pct(d.sevenDay)}`
    : t('statusNA');
  item.text = `${stale ? '$(warning)' : ICON} ${text}`;

  const max = Math.max(
    d.fiveHour ? d.fiveHour.utilization : 0,
    d.sevenDay ? d.sevenDay.utilization : 0
  );
  item.backgroundColor =
    max >= ERROR_AT ? new vscode.ThemeColor('statusBarItem.errorBackground') :
    max >= WARN_AT ? new vscode.ThemeColor('statusBarItem.warningBackground') :
    undefined;

  item.tooltip = buildTooltip(d, stale);
}

function newMd() {
  const md = new vscode.MarkdownString();
  md.supportThemeIcons = true;
  md.supportHtml = true;
  md.isTrusted = { enabledCommands: ['claudeUsage.refresh', 'claudeUsage.showLog'] };
  return md;
}

function esc(s) {
  return String(s).replace(/[&<>"'\\`*_[\]()#|]/g, c => `&#${c.charCodeAt(0)};`);
}

function muted(s) {
  return `<span style="${MUTED}">${s}</span>`;
}

function barColor(p) {
  if (p >= ERROR_AT) return '#f14c4c';
  if (p >= WARN_AT) return '#cca700';
  return '#3794ff';
}

// Bar as an inline SVG (data URI), so it does not depend on the tooltip font.
function barSvg(p) {
  const w = 260, h = 8, r = 4;
  const v = Math.max(0, Math.min(100, p));
  const fw = v > 0 ? Math.max(h, Math.round((v / 100) * w)) : 0;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
    `<rect width="${w}" height="${h}" rx="${r}" fill="#80808040"/>` +
    (fw ? `<rect width="${fw}" height="${h}" rx="${r}" fill="${barColor(v)}"/>` : '') +
    `</svg>`;
  return `![${Math.round(v)}%](data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')})`;
}

function relUntil(d) {
  let mins = Math.round((d.getTime() - Date.now()) / 60000);
  if (mins <= 0) return t('now');
  const days = Math.floor(mins / 1440); mins -= days * 1440;
  const h = Math.floor(mins / 60); const m = mins % 60;
  if (days) return h ? t('inDaysHours', days, h) : t('inDays', days);
  if (h) return m ? t('inHoursMins', h, m) : t('inHours', h);
  return t('inMins', m);
}

function absTime(d) {
  const loc = locale();
  const hm = d.toLocaleTimeString(loc, { hour: loc === 'en-US' ? 'numeric' : '2-digit', minute: '2-digit' });
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return hm;
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  if (d.toDateString() === tomorrow.toDateString()) return t('tomorrow', hm);
  if (d.getTime() - now.getTime() < 6 * 86400000) {
    return `${d.toLocaleDateString(loc, { weekday: 'short' }).replace('.', '')} ${hm}`;
  }
  return `${d.toLocaleDateString(loc, { day: '2-digit', month: '2-digit' })} ${hm}`;
}

function relAgo(d) {
  const mins = Math.floor((Date.now() - d.getTime()) / 60000);
  if (mins < 1) return t('justNow');
  if (mins < 60) return t('minsAgo', mins);
  const h = Math.floor(mins / 60);
  return mins % 60 ? t('hoursMinsAgo', h, mins % 60) : t('hoursAgo', h);
}

function limitBlock(label, utilization, resetsAt) {
  if (utilization === null || utilization === undefined) {
    return `**${esc(label)}** · --\n\n`;
  }
  const reset = resetsAt ? t('resets', relUntil(resetsAt), absTime(resetsAt)) : t('resetUnknown');
  return `**${esc(label)}** · ${Math.round(utilization)}%  \n${barSvg(utilization)}  \n${muted(reset)}\n\n`;
}

function footer() {
  const when = lastSuccessAt ? t('updated', relAgo(lastSuccessAt)) : t('noData');
  return `${muted(when)} &nbsp;·&nbsp; [$(refresh) ${t('refresh')}](command:claudeUsage.refresh)`;
}

function buildTooltip(d, stale) {
  const md = newMd();
  md.appendMarkdown(`**${t('title')}**${d.plan ? ` · ${esc(cap(d.plan))}` : ''}\n\n`);

  if (stale) {
    md.appendMarkdown(
      `$(warning) ${t('stale')}  \n${muted(esc(lastError))}  \n` +
      `[${t('viewLog')}](command:claudeUsage.showLog)\n\n`
    );
  }

  if (!d.available) {
    md.appendMarkdown(muted(t('notAvailable')) + '\n\n');
  } else {
    md.appendMarkdown(limitBlock(t('session'), d.fiveHour && d.fiveHour.utilization, d.fiveHour && d.fiveHour.resetsAt));
    md.appendMarkdown(limitBlock(t('weekly'), d.sevenDay && d.sevenDay.utilization, d.sevenDay && d.sevenDay.resetsAt));
    if (d.models.length) {
      md.appendMarkdown('---\n\n' + muted(t('byModel')) + '\n\n');
      for (const m of d.models) md.appendMarkdown(limitBlock(m.name || t('model'), m.utilization, m.resetsAt));
    }
  }

  md.appendMarkdown('---\n\n' + footer());
  return md;
}

function cap(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// ---------- util ----------

function ts() {
  return new Date().toISOString();
}

function logError(ctx, err) {
  const msg = (err && err.stack) || (err && err.message) || String(err);
  log.appendLine(`[${ts()}] ERROR ${ctx}: ${msg}`);
}

module.exports = { activate, deactivate };
