'use strict';

const vscode = require('vscode');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const TIMEOUT_MS = 30000;
const WARN_AT = 75;
const ERROR_AT = 90;

let item;
let log;
let storageDir;
let timer;
let ticker;         // re-renderiza o tooltip (tempos relativos) sem consultar
let inFlight = null;        // promise da consulta em andamento (nunca duas ao mesmo tempo)
let lastData = null;        // último resultado bom
let lastSuccessAt = null;   // Date
let lastAttemptAt = 0;      // ms
let lastError = null;       // string
let missedTick = false;     // houve tick com a janela sem foco

function activate(context) {
  log = vscode.window.createOutputChannel('Claude Usage');
  storageDir = context.globalStorageUri.fsPath;
  try { fs.mkdirSync(storageDir, { recursive: true }); } catch (e) { logError('mkdir globalStorage', e); }

  item = vscode.window.createStatusBarItem('claudeUsage.status', vscode.StatusBarAlignment.Right, 100);
  item.name = 'Claude Usage';
  item.command = 'claudeUsage.refresh';
  item.text = '$(sync~spin) Claude';
  item.tooltip = 'Consultando uso do Claude…';
  item.show();

  context.subscriptions.push(
    log,
    item,
    vscode.commands.registerCommand('claudeUsage.refresh', () => refresh('clique')),
    vscode.commands.registerCommand('claudeUsage.showLog', () => log.show(true)),
    vscode.window.onDidChangeWindowState(s => {
      if (s.focused && (missedTick || Date.now() - lastAttemptAt >= intervalMs())) {
        refresh('foco');
      }
    }),
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('claudeUsage.refreshMinutes')) startTimer();
    }),
    { dispose: () => { clearInterval(timer); clearInterval(ticker); } }
  );

  startTimer();
  ticker = setInterval(() => { if (!inFlight && (lastData || lastError)) render(); }, 60000);
  refresh('início');
}

function deactivate() {
  clearInterval(timer);
  clearInterval(ticker);
}

// ---------- agendamento ----------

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
      logError(`consulta (${reason})`, err);
    })
    .finally(() => {
      inFlight = null;
      render();
    });
  return inFlight;
}

// ---------- binário ----------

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
    log.appendLine(`[${ts()}] binário não encontrado em ${ext.extensionPath}; usando "claude" do PATH`);
  } else {
    log.appendLine(`[${ts()}] extensão anthropic.claude-code não encontrada; usando "claude" do PATH`);
  }
  return 'claude';
}

// ---------- consulta ----------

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
      // dá chance de sair sozinho; senão encerra
      const killer = setTimeout(() => { try { proc.kill(); } catch (_) { /* ignore */ } }, 3000);
      proc.once('exit', () => clearTimeout(killer));
      if (proc.exitCode !== null || proc.signalCode !== null) clearTimeout(killer);
      err ? reject(err) : resolve(value);
    };

    const timeout = setTimeout(() => {
      finish(new Error(`timeout de ${TIMEOUT_MS / 1000}s sem resposta`));
      try { proc.kill(); } catch (_) { /* ignore */ }
    }, TIMEOUT_MS);

    proc.on('error', e => finish(new Error(`falha ao iniciar ${exe}: ${e.message}`)));
    proc.stderr.on('data', d => { if (stderr.length < 4000) stderr += d; });
    proc.on('exit', code => {
      if (!settled) {
        finish(new Error(`processo saiu (código ${code}) sem responder` + (stderr ? `: ${stderr.trim().slice(0, 500)}` : '')));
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
    proc.stdin.on('error', () => { /* processo pode fechar antes; tratado em exit */ });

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
        name: typeof m.display_name === 'string' && m.display_name ? m.display_name : 'Modelo',
        utilization: num(m.utilization),
        resetsAt: date(m.resets_at),
      })),
  };
}

// ---------- interface ----------

const ICON = '$(pulse)';
const MUTED = 'color:var(--vscode-descriptionForeground);';

function pct(w) {
  return w ? `${Math.round(w.utilization)}%` : '--';
}

function render() {
  const stale = !!lastError;

  if (!lastData) {
    item.text = '$(warning) Claude: erro';
    item.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
    const md = newMd();
    md.appendMarkdown('**Uso do Claude**\n\n$(warning) Não foi possível consultar o uso.\n\n');
    md.appendMarkdown(muted(esc(lastError || 'erro desconhecido')) + '\n\n---\n\n');
    md.appendMarkdown(footer());
    item.tooltip = md;
    return;
  }

  const d = lastData;
  const text = d.available
    ? `5h ${pct(d.fiveHour)} · Sem ${pct(d.sevenDay)}`
    : 'Claude: limites n/d';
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

// barra como SVG embutido (data URI): independe da fonte do tooltip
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
  if (mins <= 0) return 'agora';
  const days = Math.floor(mins / 1440); mins -= days * 1440;
  const h = Math.floor(mins / 60); const m = mins % 60;
  if (days) return `em ${days}d${h ? ` ${h}h` : ''}`;
  if (h) return `em ${h}h${m ? ` ${m}min` : ''}`;
  return `em ${m} min`;
}

function absTime(d) {
  const hm = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return hm;
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  if (d.toDateString() === tomorrow.toDateString()) return `amanhã ${hm}`;
  if (d.getTime() - now.getTime() < 6 * 86400000) {
    return `${d.toLocaleDateString('pt-BR', { weekday: 'short' }).replace('.', '')} ${hm}`;
  }
  return `${d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })} ${hm}`;
}

function relAgo(d) {
  const mins = Math.floor((Date.now() - d.getTime()) / 60000);
  if (mins < 1) return 'agora mesmo';
  if (mins < 60) return `há ${mins} min`;
  const h = Math.floor(mins / 60);
  return `há ${h}h${mins % 60 ? ` ${mins % 60}min` : ''}`;
}

function limitBlock(label, utilization, resetsAt) {
  if (utilization === null || utilization === undefined) {
    return `**${esc(label)}** · --\n\n`;
  }
  const reset = resetsAt ? `Reinicia ${relUntil(resetsAt)} · ${absTime(resetsAt)}` : 'Reinício desconhecido';
  return `**${esc(label)}** · ${Math.round(utilization)}%  \n${barSvg(utilization)}  \n${muted(reset)}\n\n`;
}

function footer() {
  const when = lastSuccessAt ? `Atualizado ${relAgo(lastSuccessAt)}` : 'Sem dados ainda';
  return `${muted(when)} &nbsp;·&nbsp; [$(refresh) Atualizar](command:claudeUsage.refresh)`;
}

function buildTooltip(d, stale) {
  const md = newMd();
  md.appendMarkdown(`**Uso do Claude**${d.plan ? ` · ${esc(cap(d.plan))}` : ''}\n\n`);

  if (stale) {
    md.appendMarkdown(
      `$(warning) **Desatualizado:** a última consulta falhou.  \n${muted(esc(lastError))}  \n` +
      `[Ver log](command:claudeUsage.showLog)\n\n`
    );
  }

  if (!d.available) {
    md.appendMarkdown(muted('Limites de uso não disponíveis para esta conta.') + '\n\n');
  } else {
    md.appendMarkdown(limitBlock('Sessão (5h)', d.fiveHour && d.fiveHour.utilization, d.fiveHour && d.fiveHour.resetsAt));
    md.appendMarkdown(limitBlock('Semanal', d.sevenDay && d.sevenDay.utilization, d.sevenDay && d.sevenDay.resetsAt));
    if (d.models.length) {
      md.appendMarkdown('---\n\n' + muted('Por modelo') + '\n\n');
      for (const m of d.models) md.appendMarkdown(limitBlock(m.name, m.utilization, m.resetsAt));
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
  return new Date().toLocaleString('pt-BR');
}

function logError(ctx, err) {
  const msg = (err && err.stack) || (err && err.message) || String(err);
  log.appendLine(`[${ts()}] ERRO ${ctx}: ${msg}`);
}

module.exports = { activate, deactivate };
