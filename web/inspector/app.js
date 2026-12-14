/* DeepSea Memory */
// DeepSea Studio UI — pure ESM, no external dependencies, strictly XSS-safe, compatible with the original 18 TESTIDS + 12 Studio testids.

export const TESTIDS = Object.freeze([
  'prototype-state', 'memory-scope', 'memory-query', 'memory-max-chars', 'memory-max-tokens',
  'memory-recall', 'memory-status', 'memory-retry', 'memory-retract', 'memory-source', 'memory-results',
  'listener-group', 'listener-flush', 'listener-digest', 'listener-queue',
  'quicknote-key-box', 'vault-branch-acl', 'fact-dispute-queue',
]);

export const STUDIO_TESTIDS = Object.freeze([
  'studio-vault-tree', 'studio-markdown-view', 'studio-graph-canvas',
  'studio-snap-panel', 'studio-timeline-list', 'studio-connect',
]);

export const STUDIO_UPGRADE_TESTIDS = Object.freeze([
  'studio-overview-panel', 'studio-reflect-panel', 'studio-mental-models',
  'studio-reflect-query', 'studio-reflect-run', 'studio-reflect-output',
  'studio-mental-models-compile',
]);

export const STATES = Object.freeze(['idle', 'loading', 'ready', 'error']);

export function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Converts Markdown into an XSS-safe array of structured blocks (100% escaped before content is built)
 * and splits standard [[target|label]] links so the UI can create internal navigation buttons.
 */
export function parseMarkdownSafe(md) {
  const lines = String(md ?? '').replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let kind = 'p';
    let body = trimmed;
    if (trimmed.startsWith('### ')) { kind = 'h4'; body = trimmed.slice(4); }
    else if (trimmed.startsWith('## ')) { kind = 'h3'; body = trimmed.slice(3); }
    else if (trimmed.startsWith('# ')) { kind = 'h2'; body = trimmed.slice(2); }
    else if (/^[-*]\s+/.test(trimmed)) { kind = 'li'; body = trimmed.replace(/^[-*]\s+/, ''); }

    const tokens = [];
    let cursor = 0;
    for (const m of body.matchAll(/\[\[([^\[\]\n]{1,160})\]\]|`([^`\n]{1,120})`/g)) {
      if (m.index > cursor) tokens.push({ type: 'text', text: body.slice(cursor, m.index) });
      if (m[1] !== undefined) {
        const [targetPart, labelPart] = m[1].split('|');
        tokens.push({ type: 'wikilink', target: targetPart.trim(), label: (labelPart ?? targetPart).trim() });
      } else if (m[2] !== undefined) {
        tokens.push({ type: 'code', text: m[2] });
      }
      cursor = m.index + m[0].length;
    }
    if (cursor < body.length) tokens.push({ type: 'text', text: body.slice(cursor) });
    blocks.push({ kind, tokens });
  }
  return blocks;
}

/** Renders a fully XSS-safe HTML string from Markdown (used for testing & verification). */
export function renderMarkdownSafe(md) {
  const blocks = parseMarkdownSafe(md);
  if (!blocks.length) return '<p class="muted">Empty content.</p>';
  return blocks.map((b) => {
    const inner = b.tokens.map((t) => {
      if (t.type === 'wikilink') {
        return `<button type="button" class="wikilink-btn" data-wikilink="${escapeHtml(t.target)}">[[${escapeHtml(t.label)}]]</button>`;
      }
      if (t.type === 'code') return `<code>${escapeHtml(t.text)}</code>`;
      return escapeHtml(t.text);
    }).join('');
    if (b.kind === 'li') return `<p>• ${inner}</p>`;
    return `<${b.kind}>${inner}</${b.kind}>`;
  }).join('\n');
}

/** Computes deterministic coordinates on the SVG canvas for the 5 graph node groups (Sources, Entities, Facts, Lessons, Vault branches). */
export function computeGraphLayout(graph, width = 760, height = 400) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const edges = Array.isArray(graph?.edges) ? graph.edges : [];
  const cx = width / 2;
  const cy = height / 2;
  const rings = {
    source: { r: Math.min(width, height) * 0.22, color: '#1f6f3d', fill: '#e6f2eb' },
    entity: { r: Math.min(width, height) * 0.43, color: '#0e1116', fill: '#f4f4ef' },
    fact: { r: Math.min(width, height) * 0.44, color: '#8a4b00', fill: '#fff5e6' },
    lesson: { r: Math.min(width, height) * 0.44, color: '#2c5282', fill: '#edf2f7' },
    vault: { r: Math.min(width, height) * 0.30, color: '#1f6f3d', fill: '#a8ff3e' },
  };
  const grouped = new Map();
  for (const n of nodes) {
    const k = n.kind || 'source';
    if (!grouped.has(k)) grouped.set(k, []);
    grouped.get(k).push(n);
  }
  const positioned = [];
  const posMap = new Map();
  let ringOffset = 0;
  for (const [kind, list] of grouped) {
    const cfg = rings[kind] || rings.source;
    const step = (Math.PI * 2) / Math.max(1, list.length);
    list.forEach((n, idx) => {
      const angle = ringOffset + idx * step;
      const x = Math.round(cx + Math.cos(angle) * cfg.r * 1.35);
      const y = Math.round(cy + Math.sin(angle) * cfg.r * 0.85);
      const item = {
        ...n,
        x: Math.max(40, Math.min(width - 40, x)),
        y: Math.max(30, Math.min(height - 30, y)),
        stroke: cfg.color,
        fill: cfg.fill,
      };
      positioned.push(item);
      posMap.set(n.id, item);
    });
    ringOffset += 0.45;
  }
  const laidEdges = edges
    .filter((e) => posMap.has(e.from) && posMap.has(e.to))
    .map((e) => ({ ...e, x1: posMap.get(e.from).x, y1: posMap.get(e.from).y, x2: posMap.get(e.to).x, y2: posMap.get(e.to).y }));
  return { nodes: positioned, edges: laidEdges };
}

function safeCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function buildOverviewMetrics(overview) {
  const ov = overview && typeof overview === 'object' ? overview : {};
  const sources = safeCount(ov.sources);
  const records = safeCount(ov.records);
  const factsActive = safeCount(ov.facts?.active);
  const factsDisputed = safeCount(ov.facts?.disputed);
  const factsSuperseded = safeCount(ov.facts?.superseded);
  const lessons = safeCount(ov.lessons);
  const totalBranches = safeCount(ov.vault?.totalBranches);
  const readableBranches = safeCount(ov.vault?.readableBranches);
  const readableRecords = safeCount(ov.vault?.readableRecords);
  const mmActive = safeCount(ov.mentalModels?.active);
  const mmStale = safeCount(ov.mentalModels?.stale);
  const graphEdges = safeCount(ov.graph?.edges);
  const relEntries = Object.entries(ov.graph?.byRelation && typeof ov.graph.byRelation === 'object' ? ov.graph.byRelation : {})
    .slice(0, 3)
    .map(([k, v]) => `${String(k)}: ${safeCount(v)}`);
  const graphDetail = relEntries.length ? relEntries.join(' · ') : 'No links yet';

  const vecMode = String(ov.vectorIndex?.mode || 'unloaded');
  const vecCount = safeCount(ov.vectorIndex?.count);
  const vecBytes = Number(ov.vectorIndex?.bytes);
  const vecDetail = Number.isFinite(vecBytes) && vecBytes > 0
    ? `${vecCount} vector · ${formatBytes(vecBytes)}`
    : `${vecCount} vector`;

  const rerankState = String(ov.reranker?.state || 'unavailable');
  const rerankModel = ov.reranker?.model ? ` · ${String(ov.reranker.model)}` : '';
  const admissionState = String(ov.admission?.state || 'off');
  const rerankTone = (rerankState === 'ok' || rerankState === 'ready' || rerankState === 'active')
    ? 'accent'
    : (rerankState === 'degraded' ? 'warn' : 'neutral');

  return [
    {
      key: 'sources',
      label: 'Sources',
      value: String(sources),
      detail: `${records} active records`,
      tone: sources > 0 ? 'ok' : 'neutral',
    },
    {
      key: 'facts',
      label: 'Verified facts',
      value: String(factsActive),
      detail: `${factsDisputed} disputed · ${factsSuperseded} superseded`,
      tone: factsDisputed > 0 ? 'warn' : 'ok',
    },
    {
      key: 'lessons',
      label: 'Lessons',
      value: String(lessons),
      detail: 'Active in scope',
      tone: lessons > 0 ? 'ok' : 'neutral',
    },
    {
      key: 'vault',
      label: 'Vault branches',
      value: `${readableBranches}/${totalBranches}`,
      detail: `${readableRecords} readable records`,
      tone: 'ok',
    },
    {
      key: 'mentalModels',
      label: 'Mental models',
      value: String(mmActive),
      detail: `${mmStale} need refresh`,
      tone: mmStale > 0 ? 'warn' : 'ok',
    },
    {
      key: 'graph',
      label: 'Graph edges',
      value: String(graphEdges),
      detail: graphDetail,
      tone: graphEdges > 0 ? 'ok' : 'neutral',
    },
    {
      key: 'vectorIndex',
      label: 'ANN vector mode',
      value: vecMode,
      detail: vecDetail,
      tone: vecMode !== 'unloaded' ? 'accent' : 'neutral',
    },
    {
      key: 'reranker',
      label: 'Rerank status',
      value: rerankState,
      detail: `Admission: ${admissionState}${rerankModel}`,
      tone: rerankTone,
    },
  ];
}

/** Renders the scope overview metric cards as a strictly XSS-safe HTML string. */
export function renderOverviewCards(overview) {
  const cards = buildOverviewMetrics(overview);
  const htmlCards = cards.map((c) => (
    `<article class="metric-card metric-${escapeHtml(c.tone)}" data-metric="${escapeHtml(c.key)}">`
    + `<span class="metric-label">${escapeHtml(c.label)}</span>`
    + `<strong class="metric-value mono">${escapeHtml(c.value)}</strong>`
    + `<span class="metric-detail">${escapeHtml(c.detail)}</span>`
    + '</article>'
  )).join('\n');
  return `<div class="overview-grid">${htmlCards}</div>`;
}

const EV_HANDLE_RE = /\bev1_[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?\b/g;

function normalizeCitations(result, synthesisText) {
  const raw = result?.citations || result?.evidenceHandles || result?.evidence || [];
  const seen = new Set();
  const out = [];
  const push = (handle, label, sourceId) => {
    const h = String(handle || '').trim();
    if (!h || seen.has(h)) return;
    seen.add(h);
    out.push({ handle: h, label: label ? String(label) : h, sourceId: sourceId ? String(sourceId) : null });
  };
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') {
        push(item, item, null);
      } else if (item && typeof item === 'object') {
        const h = item.handle || item.evidenceHandle || item.id || '';
        const src = item.sourceId || item.source?.sourceId || null;
        const rev = item.revision ?? item.source?.revision ?? null;
        const label = item.label || (src ? `${h} (${src}${rev !== null ? `@${rev}` : ''})` : h);
        push(h, label, src);
      }
    }
  }
  for (const m of String(synthesisText || '').matchAll(EV_HANDLE_RE)) {
    push(m[0], m[0], null);
  }
  return out;
}

function normalizeContradictions(result) {
  const raw = result?.contradictions || result?.conflicts || result?.flaggedContradictions || [];
  if (!Array.isArray(raw)) return [];
  return raw.map((c) => {
    if (typeof c === 'string') return c;
    if (!c || typeof c !== 'object') return String(c ?? '');
    if (c.summary) return String(c.summary);
    if (c.message) return String(c.message);
    if (c.description) return String(c.description);
    if (c.subject || c.predicate) {
      const vals = Array.isArray(c.values) ? c.values.join(' ≠ ') : `${c.claimA ?? ''} ≠ ${c.claimB ?? ''}`;
      return `${c.subject ?? ''} · ${c.predicate ?? ''}: ${vals}`.trim();
    }
    return JSON.stringify(c);
  }).filter(Boolean);
}

/** Renders the Reflect result as an XSS-safe HTML string (uses renderMarkdownSafe + escapeHtml). */
export function renderReflectSafe(result) {
  const synthesis = String(result?.synthesis ?? result?.answer ?? result?.summary ?? result?.text ?? '');
  const citations = normalizeCitations(result, synthesis);
  const contradictions = normalizeContradictions(result);
  const parts = [`<div class="reflect-body">${renderMarkdownSafe(synthesis)}</div>`];
  if (citations.length) {
    const badges = citations.map((c) => (
      `<button type="button" class="ev-badge" data-evidence-handle="${escapeHtml(c.handle)}">${escapeHtml(c.label)}</button>`
    )).join(' ');
    parts.push(`<div class="reflect-citations">${badges}</div>`);
  }
  if (contradictions.length) {
    const items = contradictions.map((text) => `<li>${escapeHtml(text)}</li>`).join('');
    parts.push(`<div class="contradiction-box"><h4>Contradictions detected</h4><ul class="contradiction-list">${items}</ul></div>`);
  }
  return parts.join('\n');
}

/** Attaches behavior to the DOM document (real or simulated in node:test). */
export function createInspector({ document, fetch, storage = null, base = '/api/deepsea' }) {
  const $ = (id) => document.getElementById(id);
  const el = {
    state: $('prototype-state'), token: $('memory-token'), scope: $('memory-scope'), query: $('memory-query'),
    budget: $('memory-budget'), maxChars: $('memory-max-chars'), maxTokens: $('memory-max-tokens'),
    recall: $('memory-recall'), status: $('memory-status'), retry: $('memory-retry'), retract: $('memory-retract'),
    source: $('memory-source'), results: $('memory-results'), group: $('listener-group'), flush: $('listener-flush'),
    digest: $('listener-digest'), queue: $('listener-queue'), qnBox: $('quicknote-key-box'),
    qnRotate: $('quicknote-rotate'), qnResult: $('quicknote-result'), acl: $('vault-branch-acl'),
    disputes: $('fact-dispute-queue'), form: $('recall-form'),
    connect: $('studio-connect'),
    vaultTree: $('studio-vault-tree'), vaultRefresh: $('vault-refresh'),
    vaultCreateForm: $('vault-create-form'), vaultNewBranch: $('vault-new-branch'),
    vaultNewParent: $('vault-new-parent'), vaultNewLabel: $('vault-new-label'),
    sourceOpenId: $('source-open-id'), sourceOpenBtn: $('source-open-btn'),
    mdView: $('studio-markdown-view'), backlinks: $('studio-backlinks'),
    sourceEditForm: $('source-editor-form'), sourceEditId: $('source-edit-id'), sourceEditBody: $('source-edit-body'),
    graphCanvas: $('studio-graph-canvas'), graphFilter: $('graph-filter'),
    graphRefresh: $('graph-refresh'), graphDetail: $('studio-graph-detail'),
    snapBranchId: $('snap-branch-id'), snapLoadBtn: $('snap-load-btn'),
    snapRecordsList: $('snap-records-list'), vaultRecordForm: $('vault-record-form'), vaultRecordText: $('vault-record-text'),
    snapCreateForm: $('snap-create-form'), snapConflictMode: $('snap-conflict-mode'), snapReason: $('snap-reason'),
    snapFromSelect: $('snap-from-select'), snapToSelect: $('snap-to-select'),
    snapDiffBtn: $('snap-diff-btn'), snapRestoreBtn: $('snap-restore-btn'), snapDiffOutput: $('snap-diff-output'),
    timelineWindow: $('timeline-window'), timelineRefresh: $('timeline-refresh'), timelineList: $('studio-timeline-list'),
    intelScopeBadge: $('intelligence-scope-badge'),
    overviewRefresh: $('overview-refresh'), overviewPanel: $('studio-overview-panel'),
    overviewGrid: $('studio-overview-grid'), overviewStatus: $('studio-overview-status'),
    reflectForm: $('reflect-form'), reflectQuery: $('studio-reflect-query'),
    reflectRun: $('studio-reflect-run'), reflectStatus: $('studio-reflect-status'),
    reflectOutput: $('studio-reflect-output'), evidencePreview: $('studio-evidence-preview'),
    mmTopic: $('mental-model-topic'), mmRefresh: $('studio-mental-models-refresh'),
    mmCompile: $('studio-mental-models-compile'), mmStatus: $('studio-mental-models-status'),
    mmList: $('studio-mental-models-list'),
  };

  const ui = {
    state: 'idle',
    selected: null,
    lastItems: [],
    activeTab: 'recall',
    graphData: { nodes: [], edges: [] },
    activeBranch: '',
    snapshots: [],
    loadedSource: null,
    overview: null,
    mentalModels: [],
  };

  try {
    const saved = storage?.getItem('deepsea.token');
    if (saved && el.token) el.token.value = saved;
  } catch {
    void 0;
  }

  const node = (tag, text, attrs = {}) => {
    const n = document.createElement(tag);
    if (text !== undefined) n.textContent = text;
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    return n;
  };

  const svgNode = (tag, attrs = {}, text = undefined) => {
    const ns = el.graphCanvas?.namespaceURI || null;
    const n = (ns && typeof document.createElementNS === 'function')
      ? document.createElementNS(ns, tag)
      : document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
    if (text !== undefined) n.textContent = text;
    return n;
  };

  async function api(method, path, body) {
    const token = el.token?.value?.trim() || '';
    try {
      if (token) storage?.setItem('deepsea.token', token);
      else storage?.removeItem?.('deepsea.token');
    } catch {
      void 0;
    }
    const scopeId = el.scope.value.trim();
    const url = method === 'GET'
      ? `${base}${path}?${new URLSearchParams({ scopeId, ...(body || {}) }).toString()}`
      : `${base}${path}`;
    const res = await fetch(url, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: method === 'GET' ? undefined : JSON.stringify({ scopeId, ...(body || {}) }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.message || `HTTP ${res.status}`);
      err.code = data.code || `HTTP_${res.status}`;
      throw err;
    }
    return data;
  }

  function setState(state, message) {
    ui.state = state;
    el.state.textContent = state;
    el.results.setAttribute('aria-busy', state === 'loading' ? 'true' : 'false');
    el.recall.disabled = state === 'loading';
    el.recall.textContent = state === 'loading' ? 'Recalling…' : 'Recall';
    el.retry.hidden = state !== 'error';
    el.status.classList.toggle('error', state === 'error');
    if (message !== undefined) el.status.textContent = message;
    if (state !== 'ready') {
      el.retract.hidden = true;
      if (state !== 'error') el.source.hidden = true;
    }
  }

  const TAB_NAMES = ['recall', 'intelligence', 'vault', 'graph', 'snap', 'ops'];

  function switchTab(tabName) {
    ui.activeTab = tabName;
    for (const name of TAB_NAMES) {
      const pane = $(`pane-${name}`);
      const btn = $(`tab-btn-${name}`);
      if (pane) pane.hidden = name !== tabName;
      if (btn) {
        btn.classList.toggle('active', name === tabName);
        btn.setAttribute('aria-selected', name === tabName ? 'true' : 'false');
      }
    }
    if (tabName === 'graph') refreshGraph();
    if (tabName === 'vault') refreshVault();
    if (tabName === 'intelligence') {
      refreshOverview();
      refreshMentalModels();
    }
  }

  function renderItems(items) {
    ui.lastItems = items;
    const rows = items.map((item, i) => {
      const li = node('li');
      li.append(node('p', item.text));
      li.append(node('p', `${item.source.sourceId}@${item.source.revision} · score ${item.score}${item.eventDate ? ` · ${item.eventDate}` : ''}`, { class: 'meta' }));
      const pick = node('button', 'Select this source', { type: 'button', class: 'secondary', 'aria-label': `Select source ${item.source.sourceId} of result ${i + 1}` });
      pick.addEventListener('click', () => selectSource(item.source));
      const openMd = node('button', 'Open Markdown', { type: 'button', class: 'secondary' });
      openMd.addEventListener('click', () => {
        switchTab('vault');
        openSourceMarkdown(item.source.sourceId);
      });
      li.append(pick, openMd);
      return li;
    });
    el.results.replaceChildren(...rows);
  }

  function selectSource(source) {
    ui.selected = source;
    el.source.textContent = `Selected source: ${source.sourceId} (revision ${source.revision})`;
    el.source.hidden = false;
    el.retract.hidden = false;
    el.retract.focus?.();
  }

  function renderMarkdownBlocks(md) {
    const blocks = parseMarkdownSafe(md);
    if (!blocks.length) return [node('p', 'Empty content.', { class: 'muted' })];
    return blocks.map((b) => {
      const tag = b.kind === 'li' ? 'p' : b.kind;
      const box = node(tag);
      if (b.kind === 'li') box.append(node('span', '• '));
      for (const tok of b.tokens) {
        if (tok.type === 'wikilink') {
          const btn = node('button', `[[${tok.label}]]`, { type: 'button', class: 'wikilink-btn', 'data-wikilink': tok.target });
          btn.addEventListener('click', () => {
            switchTab('vault');
            openSourceMarkdown(tok.target);
          });
          box.append(btn);
        } else if (tok.type === 'code') {
          box.append(node('code', tok.text));
        } else {
          box.append(node('span', tok.text));
        }
      }
      return box;
    });
  }

  function renderOverviewDom(overview) {
    if (!el.overviewGrid) return;
    const cards = buildOverviewMetrics(overview).map((c) => {
      const art = node('article', undefined, { class: `metric-card metric-${c.tone}`, 'data-metric': c.key });
      art.append(
        node('span', c.label, { class: 'metric-label' }),
        node('strong', c.value, { class: 'metric-value mono' }),
        node('span', c.detail, { class: 'metric-detail' }),
      );
      return art;
    });
    el.overviewGrid.replaceChildren(...cards);
    if (el.intelScopeBadge) {
      el.intelScopeBadge.textContent = `Scope: ${overview?.scopeId || el.scope?.value?.trim() || 'default'}`;
    }
  }

  async function refreshOverview() {
    if (!el.overviewPanel && !el.overviewGrid) return;
    try {
      const data = await api('GET', '/studio/overview');
      ui.overview = data;
      renderOverviewDom(data);
      if (el.overviewStatus) {
        el.overviewStatus.textContent = `Synced scope ${data.scopeId || el.scope?.value?.trim() || 'default'}.`;
      }
    } catch (err) {
      if (el.overviewStatus) {
        el.overviewStatus.textContent = `Could not load overview: ${err.message} (${err.code}).`;
      }
    }
  }

  async function openEvidenceHandle(handle) {
    const h = String(handle || '').trim();
    if (!h || !el.evidencePreview) return;
    el.evidencePreview.hidden = false;
    el.evidencePreview.replaceChildren(node('p', `Verifying evidence ${h}…`, { class: 'muted' }));
    try {
      const ev = await api('GET', '/evidence/open', { handle: h });
      const parts = [
        node('p', `Verified evidence · ${ev.sourceId || 'source'}@${ev.revision ?? '?'}${ev.eventDate ? ` · ${ev.eventDate}` : ''}`, { class: 'meta' }),
        node('p', String(ev.text || '')),
      ];
      if (ev.sourceId) {
        const openBtn = node('button', 'Open source in Vault', { type: 'button', class: 'secondary' });
        openBtn.addEventListener('click', () => {
          switchTab('vault');
          openSourceMarkdown(ev.sourceId);
        });
        parts.push(openBtn);
      }
      el.evidencePreview.replaceChildren(...parts);
    } catch (err) {
      el.evidencePreview.replaceChildren(node('p', `Could not open citation ${h}: ${err.message} (${err.code}).`, { class: 'muted' }));
    }
  }

  function renderReflectDom(result) {
    if (!el.reflectOutput) return;
    const synthesis = String(result?.synthesis ?? result?.answer ?? result?.summary ?? result?.text ?? '');
    const citations = normalizeCitations(result, synthesis);
    const contradictions = normalizeContradictions(result);
    const body = node('div', undefined, { class: 'reflect-body' });
    body.append(...renderMarkdownBlocks(synthesis));
    const blocks = [body];

    if (citations.length) {
      const citeBar = node('div', undefined, { class: 'reflect-citations', 'aria-label': 'Evidence citations' });
      for (const c of citations) {
        const btn = node('button', c.label, {
          type: 'button',
          class: 'ev-badge',
          'data-evidence-handle': c.handle,
        });
        btn.addEventListener('click', () => openEvidenceHandle(c.handle));
        citeBar.append(btn);
      }
      blocks.push(citeBar);
    }

    if (contradictions.length) {
      const box = node('div', undefined, { class: 'contradiction-box' });
      box.append(node('h4', `Contradictions detected (${contradictions.length})`));
      const ul = node('ul', undefined, { class: 'contradiction-list' });
      for (const text of contradictions) ul.append(node('li', text));
      box.append(ul);
      blocks.push(box);
    }

    el.reflectOutput.replaceChildren(...blocks);
  }

  async function runReflect() {
    if (!el.reflectQuery || !el.reflectOutput) return;
    const query = el.reflectQuery.value.trim();
    if (!query) {
      if (el.reflectStatus) {
        el.reflectStatus.classList.toggle('error', true);
        el.reflectStatus.textContent = 'Enter a question before running Reflect synthesis.';
      }
      return;
    }
    if (el.reflectRun) el.reflectRun.disabled = true;
    if (el.reflectStatus) {
      el.reflectStatus.classList.toggle('error', false);
      el.reflectStatus.classList.toggle('warn', false);
      el.reflectStatus.textContent = 'Synthesizing evidence in scope…';
    }
    if (el.evidencePreview) el.evidencePreview.hidden = true;
    try {
      const out = await api('POST', '/reflect', { query });
      renderReflectDom(out);
      if (el.reflectStatus) {
        el.reflectStatus.classList.toggle('warn', Boolean(out.abstained || out.degraded));
        el.reflectStatus.textContent = out.abstained
          ? `Synthesis stopped: not enough verified evidence (${out.abstainReason || 'insufficient_evidence'}).`
          : 'Synthesis complete with verified citations.';
      }
    } catch (err) {
      if (el.reflectStatus) {
        el.reflectStatus.classList.toggle('error', true);
        el.reflectStatus.textContent = `Reflect synthesis error: ${err.message} (${err.code}).`;
      }
    } finally {
      if (el.reflectRun) el.reflectRun.disabled = false;
    }
  }

  async function refreshMentalModels() {
    if (!el.mmList) return;
    try {
      const data = await api('GET', '/mental-models/list');
      const models = data.items || data.models || [];
      ui.mentalModels = models;
      if (el.mmStatus) {
        el.mmStatus.textContent = models.length
          ? `Showing ${models.length} mental models in scope.`
          : 'No mental models in this scope yet.';
      }
      if (!models.length) {
        el.mmList.replaceChildren(node('li', 'No mental models in this scope yet.', { class: 'muted' }));
        return;
      }
      const rows = models.map((m) => {
        const li = node('li', undefined, { class: 'model-card' });
        const modelId = String(m.modelId || m.id || '');
        const title = String(m.title || m.topic || m.name || m.subject || modelId || 'Model');
        const isStale = String(m.status || '').toLowerCase() === 'stale' || Boolean(m.stale || m.isStale);
        const head = node('div', undefined, { class: 'model-head' });
        head.append(
          node('strong', title),
          node('span', isStale ? 'stale · needs refresh' : 'active', {
            class: isStale ? 'model-badge stale' : 'model-badge active',
          }),
        );
        li.append(head);
        const summary = String(m.summary || m.synthesis || m.content || m.text || '');
        if (summary) {
          const sumBox = node('div', undefined, { class: 'reflect-body' });
          sumBox.append(...renderMarkdownBlocks(summary));
          li.append(sumBox);
        }
        const cites = normalizeCitations(m, summary);
        if (cites.length) {
          const bar = node('div', undefined, { class: 'reflect-citations' });
          for (const c of cites) {
            const btn = node('button', c.label, { type: 'button', class: 'ev-badge', 'data-evidence-handle': c.handle });
            btn.addEventListener('click', () => openEvidenceHandle(c.handle));
            bar.append(btn);
          }
          li.append(bar);
        }
        const refreshOne = node('button', 'Refresh model', { type: 'button', class: 'secondary' });
        refreshOne.addEventListener('click', () => compileMentalModels({ modelId: modelId || undefined, topic: m.topic || m.title || undefined }));
        li.append(refreshOne);
        return li;
      });
      el.mmList.replaceChildren(...rows);
    } catch (err) {
      if (el.mmStatus) el.mmStatus.textContent = `Could not load mental models: ${err.message} (${err.code}).`;
    }
  }

  async function compileMentalModels({ topic, modelId } = {}) {
    if (el.mmCompile) el.mmCompile.disabled = true;
    const chosenTopic = topic !== undefined ? String(topic).trim() : (el.mmTopic?.value?.trim() || '');
    const payload = {};
    if (chosenTopic) payload.topic = chosenTopic;
    if (modelId) payload.modelId = String(modelId);
    if (el.mmStatus) el.mmStatus.textContent = 'Compiling / refreshing mental models…';
    try {
      const out = await api('POST', '/mental-models/compile', payload);
      if (el.mmStatus) {
        el.mmStatus.textContent = `Compiled mental model${out.modelId ? ` (${out.modelId})` : ''}.`;
      }
      await Promise.all([refreshMentalModels(), refreshOverview()]);
    } catch (err) {
      if (el.mmStatus) el.mmStatus.textContent = `Model compile error: ${err.message} (${err.code}).`;
    } finally {
      if (el.mmCompile) el.mmCompile.disabled = false;
    }
  }

  function renderMarkdownIntoView(src) {
    if (!el.mdView) return;
    const blocks = parseMarkdownSafe(src.text);
    const out = [
      node('p', `${src.sourceId}@${src.revision} · ${src.kind}${src.eventDate ? ` · ${src.eventDate}` : ''}`, { class: 'meta' }),
    ];
    for (const b of blocks) {
      const tag = b.kind === 'li' ? 'p' : b.kind;
      const box = node(tag);
      if (b.kind === 'li') box.append(node('span', '• '));
      for (const tok of b.tokens) {
        if (tok.type === 'wikilink') {
          const btn = node('button', `[[${tok.label}]]`, { type: 'button', class: 'wikilink-btn', 'data-wikilink': tok.target });
          btn.addEventListener('click', () => openSourceMarkdown(tok.target));
          box.append(btn);
        } else if (tok.type === 'code') {
          box.append(node('code', tok.text));
        } else {
          box.append(node('span', tok.text));
        }
      }
      out.push(box);
    }
    el.mdView.replaceChildren(...out);
    if (el.backlinks) {
      const bl = (src.backlinks || []).length
        ? src.backlinks.map((b) => {
          const li = node('li');
          const btn = node('button', `[[${b.sourceId}]]`, { type: 'button', class: 'wikilink-btn' });
          btn.addEventListener('click', () => openSourceMarkdown(b.sourceId));
          li.append(btn);
          return li;
        })
        : [node('li', 'No backlinks yet.', { class: 'muted' })];
      el.backlinks.replaceChildren(...bl);
    }
  }

  async function openSourceMarkdown(sourceId) {
    const id = String(sourceId || '').trim();
    if (!id || !el.mdView) return;
    if (el.sourceOpenId) el.sourceOpenId.value = id;
    try {
      const src = await api('GET', '/sources/get', { sourceId: id });
      ui.loadedSource = { sourceId: src.sourceId, revision: src.revision, kind: src.kind, trustLevel: src.trustLevel };
      renderMarkdownIntoView(src);
      if (el.sourceEditId) el.sourceEditId.value = src.sourceId;
      if (el.sourceEditBody) el.sourceEditBody.value = src.text;
    } catch (err) {
      ui.loadedSource = null;
      el.mdView.replaceChildren(node('p', `Could not open source "${id}": ${err.message} (${err.code}).`, { class: 'muted' }));
    }
  }

  async function doRecall() {
    const query = el.query.value.trim();
    if (!query) {
      setState('error', 'Enter a question before recalling.');
      return;
    }
    setState('loading', 'Recalling…');
    try {
      const out = await api('POST', '/recall', {
        query,
        budget: el.budget?.value || undefined,
        maxChars: Number(el.maxChars.value) || undefined,
        maxTokens: Number(el.maxTokens.value) || undefined,
      });
      renderItems(out.items || []);
      ui.selected = null;
      el.source.hidden = true;
      el.status.classList.toggle('warn', Boolean(out.abstained || out.degraded));
      if (out.abstained) {
        setState('ready', `Refused to answer: not enough verified evidence (${out.abstainReason || 'insufficient_evidence'}).`);
      } else {
        setState('ready', out.items.length
          ? `${out.items.length} results · ${out.usage.tokens} tokens · ${out.usage.chars} chars${out.truncated ? ' · trimmed to budget' : ''}${out.degraded ? ' · degraded mode (lexical only)' : ''}`
          : 'No results in this scope.');
      }
      refreshQueue();
      refreshVault();
      refreshTimeline();
    } catch (err) {
      setState('error', `Recall error: ${err.message} (${err.code}). Previous data was kept.`);
    }
  }

  async function doRetract() {
    if (!ui.selected) return;
    try {
      const out = await api('POST', '/sources/retract', { sourceId: ui.selected.sourceId });
      el.status.textContent = `Revoked ${ui.selected.sourceId} (${out.affectedChunks} chunks).`;
      ui.selected = null;
      await doRecall();
    } catch (err) {
      setState('error', `Revoke error: ${err.message} (${err.code}).`);
    }
  }

  async function refreshQueue() {
    try {
      const q = await api('GET', '/queue/status');
      el.queue.textContent = `Pending ${q.pending} · processing ${q.leased} · dead-letter ${q.dead} · oldest ${Math.round(q.oldestAgeMs / 1000)} s`;
    } catch (err) {
      el.queue.textContent = `Could not read the queue: ${err.message}`;
    }
  }

  async function refreshVault() {
    try {
      const [tree, disputes, qn] = await Promise.all([
        api('GET', '/vault/tree'),
        api('GET', '/vault/disputes'),
        api('GET', '/vault/quicknote/status').catch(() => null),
      ]);
      const nodes = tree.nodes || [];
      el.acl.replaceChildren(...(nodes.length
        ? nodes.map((n) => node('li', `${n.branchId} · access ${n.mode || 'none'} · ${n.records} records${n.isLeaf ? '' : ' (parent folder)'}`))
        : [node('li', 'No branches yet.', { class: 'muted' })]));

      if (el.vaultTree) {
        el.vaultTree.replaceChildren(...(nodes.length
          ? nodes.map((n) => {
            const li = node('li');
            const row = node('div', undefined, { class: 'tree-row' });
            const title = node('span', `${n.parentId ? '↳ ' : ''}${n.label} (${n.branchId})`);
            const badge = node('span', n.isLeaf ? `leaf · ${n.mode || 'none'} · ${n.records}` : 'parent folder', {
              class: n.isLeaf ? 'tree-badge leaf' : 'tree-badge',
            });
            row.append(title, badge);
            if (n.isLeaf) {
              const openBtn = node('button', 'Open SNAP', { type: 'button', class: 'secondary' });
              openBtn.addEventListener('click', () => {
                ui.activeBranch = n.branchId;
                if (el.snapBranchId) el.snapBranchId.value = n.branchId;
                switchTab('snap');
                loadBranchSnapView(n.branchId);
              });
              row.append(openBtn);
            }
            li.append(row);
            return li;
          })
          : [node('li', 'No Vault branches in this scope yet.', { class: 'muted' })]));
      }

      const dList = disputes.items || disputes.disputes || [];
      el.disputes.replaceChildren(...(dList.length
        ? dList.map((f) => {
          const li = node('li', `${f.subject} · ${f.predicate} = ${f.value} (rank ${f.authorityRank ?? f.authority ?? '?'}) `);
          const acc = node('button', 'Accept', { type: 'button', class: 'secondary' });
          const rej = node('button', 'Reject', { type: 'button', class: 'secondary' });
          acc.addEventListener('click', () => resolveDispute(f.factId, 'accept'));
          rej.addEventListener('click', () => resolveDispute(f.factId, 'reject'));
          li.append(acc, rej);
          return li;
        })
        : [node('li', 'No disputes.', { class: 'muted' })]));

      if (el.qnResult && qn) {
        el.qnResult.textContent = qn.keyLast4 ? `Current key ends with …${qn.keyLast4}` : 'No QuickNote key yet.';
      }
    } catch {
      void 0;
    }
  }

  async function resolveDispute(factId, choice) {
    try {
      await api('POST', '/vault/fact/resolve', { factId, choice });
      await refreshVault();
    } catch (err) {
      setState('error', `Could not process the dispute: ${err.message} (${err.code}).`);
    }
  }

  async function refreshGraph() {
    if (!el.graphCanvas) return;
    try {
      const data = await api('GET', '/studio/graph', { limit: 80 });
      ui.graphData = data;
      renderGraphSvg();
    } catch (err) {
      if (el.graphDetail) el.graphDetail.textContent = `Could not load the graph: ${err.message} (${err.code}).`;
    }
  }

  function renderGraphSvg() {
    if (!el.graphCanvas) return;
    const filter = el.graphFilter?.value || 'all';
    const rawNodes = ui.graphData.nodes || [];
    const filteredNodes = filter === 'all' ? rawNodes : rawNodes.filter((n) => n.kind === filter);
    const keepIds = new Set(filteredNodes.map((n) => n.id));
    const filteredEdges = (ui.graphData.edges || []).filter((e) => keepIds.has(e.from) && keepIds.has(e.to));
    const laid = computeGraphLayout({ nodes: filteredNodes, edges: filteredEdges }, 760, 400);

    const children = [];
    for (const e of laid.edges) {
      children.push(svgNode('line', {
        x1: e.x1, y1: e.y1, x2: e.x2, y2: e.y2,
        stroke: e.kind === 'wikilink' ? '#1f6f3d' : '#d6d6cc',
        'stroke-width': e.kind === 'wikilink' ? 2 : 1.2,
      }));
    }
    for (const n of laid.nodes) {
      const g = svgNode('g', { 'data-node-id': n.id, tabindex: '0', role: 'button', 'aria-label': `${n.kind}: ${n.label}` });
      g.append(svgNode('circle', { cx: n.x, cy: n.y, r: n.kind === 'source' ? 12 : 9, fill: n.fill, stroke: n.stroke, 'stroke-width': 2 }));
      g.append(svgNode('text', { x: n.x, y: n.y + 22, 'text-anchor': 'middle', 'font-size': 11, fill: '#0e1116' }, String(n.label).slice(0, 22)));
      g.addEventListener('click', () => {
        if (el.graphDetail) {
          el.graphDetail.textContent = `[${n.kind}] ${n.label}${n.sourceId ? ` · source ${n.sourceId}` : ''}${n.value ? ` · ${n.value}` : ''}`;
        }
        if (n.sourceId) {
          openSourceMarkdown(n.sourceId);
        }
      });
      children.push(g);
    }
    if (!laid.nodes.length) {
      children.push(svgNode('text', { x: 380, y: 200, 'text-anchor': 'middle', 'font-size': 14, fill: '#4a5560' }, 'No data nodes in this scope yet.'));
    }
    el.graphCanvas.replaceChildren(...children);
  }

  async function refreshTimeline() {
    if (!el.timelineList) return;
    try {
      const win = el.timelineWindow?.value || 'last 30 days';
      const data = await api('GET', '/studio/timeline', { window: win, limit: 30 });
      const rows = data.items || [];
      el.timelineList.replaceChildren(...(rows.length
        ? rows.map((r) => {
          const li = node('li');
          li.append(node('strong', `${r.eventDate} · `, { class: 'mono' }));
          li.append(node('span', `${r.text.slice(0, 140)} `));
          const btn = node('button', r.sourceId, { type: 'button', class: 'wikilink-btn' });
          btn.addEventListener('click', () => {
            switchTab('vault');
            openSourceMarkdown(r.sourceId);
          });
          li.append(btn);
          return li;
        })
        : [node('li', 'No events in this time window.', { class: 'muted' })]));
    } catch (err) {
      el.timelineList.replaceChildren(node('li', `Could not load the timeline: ${err.message}`, { class: 'muted' }));
    }
  }

  async function loadBranchSnapView(branchId) {
    const id = String(branchId || el.snapBranchId?.value || '').trim();
    if (!id) return;
    ui.activeBranch = id;
    try {
      const [recs, snaps] = await Promise.all([
        api('GET', '/vault/records', { branchId: id }),
        api('GET', '/vault/snapshots', { branchId: id }),
      ]);
      const rList = recs.items || recs.records || [];
      if (el.snapRecordsList) {
        el.snapRecordsList.replaceChildren(...(rList.length
          ? rList.map((r) => node('li', `[${r.recordId}] ${r.text}`))
          : [node('li', 'This leaf branch has no records yet.', { class: 'muted' })]));
      }
      ui.snapshots = snaps.snapshots || [];
      for (const sel of [el.snapFromSelect, el.snapToSelect]) {
        if (!sel) continue;
        sel.replaceChildren(...(ui.snapshots.length
          ? ui.snapshots.map((s) => node('option', `${s.snapshotId} (${s.conflictMode} · ${s.recordCount} records · ${s.reason})`, { value: s.snapshotId }))
          : [node('option', 'No SNAP yet', { value: '' })]));
      }
      if (el.snapToSelect && ui.snapshots.length >= 2) el.snapToSelect.value = ui.snapshots[0].snapshotId;
      if (el.snapFromSelect && ui.snapshots.length >= 2) el.snapFromSelect.value = ui.snapshots[1].snapshotId;
    } catch (err) {
      if (el.snapDiffOutput) el.snapDiffOutput.textContent = `Error loading branch "${id}": ${err.message} (${err.code}).`;
    }
  }

  async function doFlush() {
    const groupId = el.group.value.trim();
    if (!groupId) {
      el.digest.textContent = 'Enter a group id before distilling.';
      return;
    }
    try {
      await api('POST', '/groups/flush', { groupId });
      const d = await api('GET', '/groups/digest', { groupId });
      if (d.digest) el.digest.textContent = d.digest;
      else if (Array.isArray(d.digests) && d.digests.length) el.digest.textContent = d.digests.map((x) => `[${x.recordCount} tin] ${x.text}`).join('\n---\n');
      else el.digest.textContent = 'The group has no digest yet.';
    } catch (err) {
      el.digest.textContent = `Distillation error: ${err.message} (${err.code})`;
    }
  }

  async function doRotate() {
    try {
      const step1 = await api('POST', '/vault/quicknote/rotate', {});
      const last4 = String(step1.key || '').slice(-4);
      el.qnResult.textContent = `Step 1: confirm within 4 seconds to activate key …${last4}.`;
      const confirmBtn = node('button', 'Confirm key rotation (4s)', { type: 'button', class: 'secondary' });
      confirmBtn.addEventListener('click', async () => {
        try {
          const step2 = await api('POST', '/vault/quicknote/rotate', { confirmToken: step1.confirmToken });
          el.qnResult.textContent = `New key rotated (only the last 4 characters shown): …${step2.keyLast4}`;
          confirmBtn.remove();
        } catch (err) {
          el.qnResult.textContent = `Key confirmation error: ${err.message} (${err.code})`;
        }
      });
      el.qnBox.append(confirmBtn);
    } catch (err) {
      el.qnResult.textContent = `Key rotation error: ${err.message} (${err.code})`;
    }
  }

  el.form.addEventListener('submit', (ev) => { ev.preventDefault(); doRecall(); });
  el.retry.addEventListener('click', () => doRecall());
  el.retract.addEventListener('click', () => doRetract());
  el.flush.addEventListener('click', () => doFlush());
  if (el.qnRotate) el.qnRotate.addEventListener('click', () => doRotate());

  for (const name of TAB_NAMES) {
    const btn = $(`tab-btn-${name}`);
    if (btn) btn.addEventListener('click', () => switchTab(name));
  }
  if (el.connect) {
    el.connect.addEventListener('click', async () => {
      await Promise.all([refreshQueue(), refreshVault(), refreshTimeline(), refreshOverview()]);
      if (ui.activeTab === 'graph') await refreshGraph();
      if (ui.activeTab === 'intelligence') await refreshMentalModels();
    });
  }
  if (el.overviewRefresh) el.overviewRefresh.addEventListener('click', () => refreshOverview());
  if (el.reflectForm) el.reflectForm.addEventListener('submit', (ev) => { ev.preventDefault(); runReflect(); });
  if (el.mmRefresh) el.mmRefresh.addEventListener('click', () => refreshMentalModels());
  if (el.mmCompile) el.mmCompile.addEventListener('click', () => compileMentalModels());
  if (el.vaultRefresh) el.vaultRefresh.addEventListener('click', () => refreshVault());
  if (el.vaultCreateForm) {
    el.vaultCreateForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        await api('POST', '/vault/node', {
          branchId: el.vaultNewBranch.value.trim(),
          parentId: el.vaultNewParent.value.trim() || undefined,
          label: el.vaultNewLabel.value.trim() || el.vaultNewBranch.value.trim(),
        });
        el.vaultNewBranch.value = '';
        el.vaultNewLabel.value = '';
        await refreshVault();
      } catch (err) {
        setState('error', `Could not create the branch: ${err.message} (${err.code}).`);
      }
    });
  }
  if (el.sourceOpenBtn) el.sourceOpenBtn.addEventListener('click', () => openSourceMarkdown(el.sourceOpenId?.value));
  if (el.sourceEditForm) {
    el.sourceEditForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        const editedId = el.sourceEditId.value.trim();
        const content = el.sourceEditBody.value.trim();
        const isExisting = Boolean(
          editedId
          && ui.loadedSource
          && ui.loadedSource.sourceId === editedId
          && Number.isInteger(ui.loadedSource.revision),
        );
        const out = isExisting
          ? await api('POST', '/sources/revise', {
            sourceId: editedId,
            revision: ui.loadedSource.revision,
            content,
          })
          : await api('POST', '/sources/ingest', {
            sourceId: editedId || undefined,
            content,
            kind: 'note',
          });
        await openSourceMarkdown(out.sourceId);
        await refreshTimeline();
      } catch (err) {
        setState('error', `Could not save the source: ${err.message} (${err.code}).`);
      }
    });
  }
  if (el.graphRefresh) el.graphRefresh.addEventListener('click', () => refreshGraph());
  if (el.graphFilter) el.graphFilter.addEventListener('change', () => renderGraphSvg());
  if (el.timelineRefresh) el.timelineRefresh.addEventListener('click', () => refreshTimeline());
  if (el.snapLoadBtn) el.snapLoadBtn.addEventListener('click', () => loadBranchSnapView(el.snapBranchId?.value));
  if (el.vaultRecordForm) {
    el.vaultRecordForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        await api('POST', '/vault/record', { branchId: ui.activeBranch || el.snapBranchId.value.trim(), text: el.vaultRecordText.value.trim() });
        el.vaultRecordText.value = '';
        await loadBranchSnapView(ui.activeBranch || el.snapBranchId.value.trim());
      } catch (err) {
        if (el.snapDiffOutput) el.snapDiffOutput.textContent = `Could not write the record: ${err.message} (${err.code}).`;
      }
    });
  }
  if (el.snapCreateForm) {
    el.snapCreateForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        const b = ui.activeBranch || el.snapBranchId.value.trim();
        await api('POST', '/vault/snapshot', {
          branchId: b,
          conflictMode: el.snapConflictMode?.value || 'merge',
          reason: el.snapReason?.value?.trim() || 'manual',
        });
        await loadBranchSnapView(b);
      } catch (err) {
        if (el.snapDiffOutput) el.snapDiffOutput.textContent = `Could not create the SNAP: ${err.message} (${err.code}).`;
      }
    });
  }
  if (el.snapDiffBtn) {
    el.snapDiffBtn.addEventListener('click', async () => {
      try {
        const fromId = el.snapFromSelect?.value;
        const toId = el.snapToSelect?.value;
        const diff = await api('GET', '/vault/diff', { fromId, toId });
        const lines = [
          node('p', `Compare ${fromId} -> ${toId}: +${diff.added.length} added · -${diff.removed.length} removed · ${diff.unchanged} unchanged`),
          ...diff.added.map((item) => node('p', `+ ${typeof item === 'string' ? item : (item.text || item.recordId || JSON.stringify(item))}`, { class: 'diff-add' })),
          ...diff.removed.map((item) => node('p', `- ${typeof item === 'string' ? item : (item.text || item.recordId || JSON.stringify(item))}`, { class: 'diff-del' })),
        ];
        el.snapDiffOutput.replaceChildren(...lines);
      } catch (err) {
        el.snapDiffOutput.textContent = `Diff error: ${err.message} (${err.code}).`;
      }
    });
  }
  if (el.snapRestoreBtn) {
    el.snapRestoreBtn.addEventListener('click', async () => {
      try {
        const snapshotId = el.snapFromSelect?.value;
        const out = await api('POST', '/vault/restore', { snapshotId });
        el.snapDiffOutput.textContent = `Restored ${out.restored} records (created new SNAP ${out.snapshotId}${out.preRestoreSnapshotId ? `, pre-restore snapshot ${out.preRestoreSnapshotId}` : ''}).`;
        await loadBranchSnapView(ui.activeBranch || el.snapBranchId.value.trim());
      } catch (err) {
        el.snapDiffOutput.textContent = `Restore error: ${err.message} (${err.code}).`;
      }
    });
  }

  if (el.state && !el.state.textContent) el.state.textContent = 'idle';

  return {
    ui,
    doRecall,
    doRetract,
    doFlush,
    doRotate,
    refreshQueue,
    refreshVault,
    refreshGraph,
    refreshTimeline,
    refreshOverview,
    runReflect,
    openEvidenceHandle,
    refreshMentalModels,
    compileMentalModels,
    openSourceMarkdown,
    loadBranchSnapView,
    switchTab,
    selectSource,
  };
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  createInspector({ document, fetch: window.fetch.bind(window), storage: window.sessionStorage });
}
