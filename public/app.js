'use strict';

// State 
const state = {
  model: '',
  messages: [],   // { role, content, ts, stats? }
  params: {
    temperature: 0.7,
    top_p: 0.95,
    top_k: 40,
    repeat_penalty: 1.1,
    max_tokens: 2048,
    seed: -1,
    stop: [],
  },
  systemPrompt: '',
  isGenerating: false,
  abortController: null,
  renderMarkdown: true,
  session: { requests: 0, tokens: 0, time: 0 },
  lastRequest: null,
  lastStats: null,
};

const PRESETS = {
  default:  { temperature: 0.7,  top_p: 0.95, top_k: 40,  repeat_penalty: 1.1 },
  creative: { temperature: 1.2,  top_p: 0.98, top_k: 80,  repeat_penalty: 1.05 },
  precise:  { temperature: 0.1,  top_p: 0.9,  top_k: 20,  repeat_penalty: 1.15 },
  code:     { temperature: 0.15, top_p: 0.95, top_k: 20,  repeat_penalty: 1.2 },
};

// DOM refs 
const $ = id => document.getElementById(id);
const dom = {
  statusDot:      $('status-dot'),
  statusLabel:    $('status-label'),
  modelSelect:    $('model-select'),
  messages:       $('messages'),
  userInput:      $('user-input'),
  btnSend:        $('btn-send'),
  btnStop:        $('btn-stop'),
  btnNewChat:     $('btn-new-chat'),
  btnExport:      $('btn-export'),
  btnToggleLeft:  $('btn-toggle-left'),
  btnToggleRight: $('btn-toggle-right'),
  leftPanel:      $('left-panel'),
  rightPanel:     $('right-panel'),
  systemPrompt:   $('system-prompt'),
  liveTokens:     $('live-tokens'),
  chkMarkdown:    $('chk-markdown'),
  consoleLog:     $('console-log'),
  btnClearConsole:$('btn-clear-console'),
  lmUrl:          $('lm-url'),
  ctxInfo:        $('ctx-info'),

  // Stats
  stModel:        $('st-model'),
  stFinish:       $('st-finish'),
  stPromptTok:    $('st-prompt-tok'),
  stCompTok:      $('st-comp-tok'),
  stTotalTok:     $('st-total-tok'),
  stTtft:         $('st-ttft'),
  stElapsed:      $('st-elapsed'),
  stTps:          $('st-tps'),
  sessReqs:       $('sess-reqs'),
  sessTokens:     $('sess-tokens'),
  sessTime:       $('sess-time'),

  // Raw
  rawRequest:     $('raw-request'),
  rawResponse:    $('raw-response'),
};

// Init 
async function init() {
  setupEventHandlers();
  setupParamSync();
  setupTabs();
  setupRawTabs();
  connectDebugStream();
  await loadConfig();
  await loadModels();
  showEmptyState();
}

// Config & models 
async function loadConfig() {
  try {
    const r = await fetch('/api/config');
    const { lmBase } = await r.json();
    dom.lmUrl.textContent = lmBase;
  } catch (_) {}
}

async function loadModels() {
  setStatus('connecting');
  try {
    const r = await fetch('/api/models');
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    const models = data.data || [];

    dom.modelSelect.innerHTML = '';
    if (models.length === 0) {
      dom.modelSelect.innerHTML = '<option value="">No models loaded in LM Studio</option>';
      setStatus('error', 'No models');
      return;
    }

    models.forEach(m => {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.id;
      dom.modelSelect.appendChild(opt);
    });
    dom.modelSelect.disabled = false;
    state.model = models[0].id;
    dom.modelSelect.value = state.model;
    setStatus('connected', `${models.length} model${models.length > 1 ? 's' : ''}`);
    dom.btnSend.disabled = false;

    // Try to get context window from model metadata
    const m = models[0];
    if (m.context_length) dom.ctxInfo.textContent = m.context_length.toLocaleString() + ' tokens';
  } catch (err) {
    setStatus('error', 'Cannot reach LM Studio');
    consolePush('err', `Failed to load models: ${err.message}`);
  }
}

// Connection status 
function setStatus(state, label) {
  dom.statusDot.className = `status-dot ${state === 'connected' ? 'connected' : state === 'error' ? 'disconnected' : 'connecting'}`;
  dom.statusLabel.textContent = label || state;
}

// Debug console SSE stream 
function connectDebugStream() {
  const es = new EventSource('/api/events/stream');
  es.onmessage = e => {
    try {
      const ev = JSON.parse(e.data);
      handleServerEvent(ev);
    } catch (_) {}
  };
  es.onerror = () => consolePush('sys', 'Debug stream reconnecting…');
}

function handleServerEvent(ev) {
  switch (ev.type) {
    case 'req':
      consolePush('req', `${ev.method} ${ev.path}${ev.model ? ` [${ev.model}]` : ''}`);
      break;
    case 'res':
      consolePush('res', `HTTP ${ev.status}${ev.streaming ? ' · streaming' : ''}${ev.count != null ? ` · ${ev.count} models` : ''}`);
      break;
    case 'err':
      consolePush('err', ev.msg || JSON.stringify(ev));
      break;
    case 'sys':
      consolePush('sys', ev.msg);
      break;
    case 'stat':
      consolePush('stat',
        `done · ${ev.completionTokens ?? ev.streamChunks}tok · ${ev.tokensPerSec ?? '?'}t/s · ${ev.elapsed}ms · finish:${ev.finishReason}`);
      updateStats(ev);
      break;
  }
}

// Send message 
async function sendMessage() {
  const content = dom.userInput.value.trim();
  if (!content || state.isGenerating) return;

  // Build message list
  const userMsg = { role: 'user', content, ts: Date.now() };
  state.messages.push(userMsg);
  renderMessage(userMsg, state.messages.length - 1);
  dom.userInput.value = '';
  autoResizeTextarea(dom.userInput);

  // Build payload
  const messages = [];
  if (state.systemPrompt.trim()) {
    messages.push({ role: 'system', content: state.systemPrompt.trim() });
  }
  messages.push(...state.messages.map(m => ({ role: m.role, content: m.content })));

  const stopSeqs = dom.p_stop.value.trim()
    ? dom.p_stop.value.split('\n').map(s => s.trim()).filter(Boolean)
    : undefined;

  const payload = {
    model: state.model,
    messages,
    temperature: parseFloat(dom.p_temperature.value),
    top_p:       parseFloat(dom.p_top_p.value),
    top_k:       parseInt(dom.p_top_k.value, 10),
    repeat_penalty: parseFloat(dom.p_repeat_penalty.value),
    max_tokens:  parseInt(dom.p_max_tokens.value, 10),
    ...(parseInt(dom.p_seed.value, 10) !== -1 && { seed: parseInt(dom.p_seed.value, 10) }),
    ...(stopSeqs?.length && { stop: stopSeqs }),
  };

  // Store raw request
  state.lastRequest = payload;
  renderRawJson('request', payload);

  setGenerating(true);

  // Placeholder assistant message
  const assistantMsg = { role: 'assistant', content: '', ts: Date.now(), stats: null };
  state.messages.push(assistantMsg);
  const msgIndex = state.messages.length - 1;
  const msgEl = renderMessage(assistantMsg, msgIndex, true); // streaming=true

  const bodyEl = msgEl.querySelector('.message-body');
  bodyEl.innerHTML = '<div class="typing-dots"><span></span><span></span><span></span></div>';

  scrollToBottom();

  // Track per-generation timing on frontend too
  const genStart = performance.now();
  let chunkCount = 0;
  let rawResponseChunks = [];

  state.abortController = new AbortController();

  try {
    const response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: state.abortController.signal,
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Server returned ${response.status}: ${errText}`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let fullContent = '';
    let firstChunk = true;
    let stats = null;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const raw = line.slice(6).trim();
        if (raw === '[DONE]') continue;

        let chunk;
        try { chunk = JSON.parse(raw); } catch (_) { continue; }

        // Stats injected by our proxy
        if (chunk.__stats) {
          stats = chunk;
          continue;
        }

        rawResponseChunks.push(chunk);

        const delta = chunk.choices?.[0]?.delta?.content || '';
        if (delta) {
          if (firstChunk) {
            bodyEl.innerHTML = '';
            firstChunk = false;
          }
          chunkCount++;
          fullContent += delta;
          renderStreamingContent(bodyEl, fullContent, true);
          dom.liveTokens.textContent = `${chunkCount} tokens`;
          scrollToBottom(true);
        }
      }
    }

    // Finalize
    renderStreamingContent(bodyEl, fullContent, false);
    assistantMsg.content = fullContent;
    assistantMsg.stats = stats;

    if (stats) {
      renderMessageFooter(msgEl, stats);
      renderRawJson('response', rawResponseChunks);
      updateStats(stats);
    }

    dom.liveTokens.textContent = '';
  } catch (err) {
    if (err.name === 'AbortError') {
      // User stopped generation — show what we have
      renderStreamingContent(bodyEl, assistantMsg.content, false);
      consolePush('sys', 'Generation stopped by user');
    } else {
      bodyEl.innerHTML = `<span style="color:var(--red)">${escHtml(err.message)}</span>`;
      consolePush('err', err.message);
    }
  }

  setGenerating(false);
  state.abortController = null;
  scrollToBottom();
}

// Render helpers 
function renderMessage(msg, index, streaming = false) {
  const el = document.createElement('div');
  el.className = `message ${msg.role}`;
  el.dataset.index = index;

  const ts = new Date(msg.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

  el.innerHTML = `
    <div class="message-header">
      <span class="msg-role">${msg.role}</span>
      <span class="msg-time">${ts}</span>
      <div class="message-actions">
        <button class="msg-btn copy-btn" title="Copy">Copy</button>
        ${msg.role === 'assistant' && !streaming ? '<button class="msg-btn retry-btn" title="Retry">↺ Retry</button>' : ''}
      </div>
    </div>
    <div class="message-body">${
      streaming ? '' : (state.renderMarkdown && msg.role !== 'user'
        ? renderMarkdown(msg.content)
        : escHtml(msg.content).replace(/\n/g, '<br>'))
    }</div>
    ${msg.stats ? renderFooterHtml(msg.stats) : ''}
  `;

  el.querySelector('.copy-btn').addEventListener('click', () => {
    navigator.clipboard.writeText(msg.content).then(() => {
      const btn = el.querySelector('.copy-btn');
      btn.textContent = 'Copied!';
      setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
    });
  });

  const retryBtn = el.querySelector('.retry-btn');
  if (retryBtn) {
    retryBtn.addEventListener('click', () => retryLastResponse(index));
  }

  dom.messages.appendChild(el);
  return el;
}

function renderStreamingContent(bodyEl, content, streaming) {
  if (state.renderMarkdown) {
    bodyEl.innerHTML = renderMarkdown(content);
    if (streaming) bodyEl.classList.add('stream-cursor');
    else bodyEl.classList.remove('stream-cursor');
  } else {
    bodyEl.textContent = content;
    if (streaming) bodyEl.classList.add('stream-cursor');
    else bodyEl.classList.remove('stream-cursor');
  }
  addCodeCopyButtons(bodyEl);
  if (typeof hljs !== 'undefined') {
    bodyEl.querySelectorAll('pre code:not(.highlighted)').forEach(block => {
      hljs.highlightElement(block);
      block.classList.add('highlighted');
    });
  }
}

function renderMessageFooter(msgEl, stats) {
  let footer = msgEl.querySelector('.message-footer');
  if (!footer) {
    footer = document.createElement('div');
    footer.className = 'message-footer';
    msgEl.appendChild(footer);
  }
  footer.innerHTML = renderFooterHtml(stats);
}

function renderFooterHtml(s) {
  if (!s) return '';
  const toks = s.completionTokens ?? s.streamChunks ?? '?';
  const tps  = s.tokensPerSec   != null ? s.tokensPerSec : '?';
  const ttft = s.ttft           != null ? `${s.ttft}ms` : '?';
  const elapsed = s.elapsed     != null ? `${(s.elapsed/1000).toFixed(2)}s` : '?';
  const frClass = s.finishReason === 'stop' ? 'finish-stop' : s.finishReason === 'length' ? 'finish-length' : '';
  return `
    <div class="message-footer">
      <span class="msg-stat">tokens: <span class="val">${toks}</span></span>
      <span class="msg-stat">speed: <span class="val">${tps} t/s</span></span>
      <span class="msg-stat">ttft: <span class="val">${ttft}</span></span>
      <span class="msg-stat">total: <span class="val">${elapsed}</span></span>
      <span class="msg-stat">stop: <span class="val ${frClass}">${s.finishReason ?? '?'}</span></span>
      ${s.promptTokens != null ? `<span class="msg-stat">prompt: <span class="val">${s.promptTokens}</span></span>` : ''}
    </div>
  `;
}

function addCodeCopyButtons(el) {
  el.querySelectorAll('pre:not([data-btn-added])').forEach(pre => {
    pre.dataset.btnAdded = '1';
    const code = pre.querySelector('code');
    const lang = code?.className?.replace('language-', '').replace(' hljs', '').trim() || '';
    const header = document.createElement('div');
    header.className = 'code-block-header';
    header.innerHTML = `<span>${lang}</span><button class="copy-code-btn">Copy code</button>`;
    header.querySelector('.copy-code-btn').addEventListener('click', () => {
      navigator.clipboard.writeText(code?.textContent || '').then(() => {
        header.querySelector('.copy-code-btn').textContent = 'Copied!';
        setTimeout(() => { header.querySelector('.copy-code-btn').textContent = 'Copy code'; }, 1500);
      });
    });
    pre.parentNode.insertBefore(header, pre);
  });
}

function renderMarkdown(text) {
  if (typeof marked === 'undefined') return escHtml(text).replace(/\n/g, '<br>');
  return marked.parse(text, { breaks: true, gfm: true });
}

function escHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showEmptyState() {
  if (state.messages.length === 0) {
    dom.messages.innerHTML = `
      <div class="empty-state">
        <div class="big">◉</div>
        <div class="sub">Start a conversation<br><span style="color:var(--accent)">${state.model || 'Select a model above'}</span></div>
      </div>`;
  }
}

function clearEmptyState() {
  const empty = dom.messages.querySelector('.empty-state');
  if (empty) dom.messages.innerHTML = '';
}

// Stats panel 
function updateStats(s) {
  state.lastStats = s;

  dom.stModel.textContent    = s.model ?? state.model ?? '—';
  dom.stFinish.textContent   = s.finishReason ?? '—';
  dom.stPromptTok.textContent = s.promptTokens     != null ? s.promptTokens     : '—';
  dom.stCompTok.textContent  = s.completionTokens  != null ? s.completionTokens : (s.streamChunks ?? '—');
  dom.stTotalTok.textContent = s.totalTokens       != null ? s.totalTokens      : '—';
  dom.stTtft.textContent     = s.ttft              != null ? `${s.ttft} ms`      : '—';
  dom.stElapsed.textContent  = s.elapsed           != null ? `${(s.elapsed/1000).toFixed(2)} s` : '—';
  dom.stTps.textContent      = s.tokensPerSec      != null ? `${s.tokensPerSec} t/s` : '—';

  // Session totals
  state.session.requests++;
  state.session.tokens  += s.completionTokens ?? s.streamChunks ?? 0;
  state.session.time    += s.elapsed ?? 0;

  dom.sessReqs.textContent   = state.session.requests;
  dom.sessTokens.textContent = state.session.tokens.toLocaleString();
  dom.sessTime.textContent   = `${(state.session.time / 1000).toFixed(1)} s`;
}

// Raw JSON viewer 
function renderRawJson(which, data) {
  const el = which === 'request' ? dom.rawRequest : dom.rawResponse;
  el.innerHTML = syntaxHighlightJson(JSON.stringify(data, null, 2));
}

function syntaxHighlightJson(json) {
  return json
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"(\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?/g, match => {
      if (/:$/.test(match)) return `<span class="json-key">${match}</span>`;
      return `<span class="json-str">${match}</span>`;
    })
    .replace(/\b(-?\d+\.?\d*(?:[eE][+-]?\d+)?)\b/g, '<span class="json-num">$1</span>')
    .replace(/\b(true|false)\b/g, '<span class="json-bool">$1</span>')
    .replace(/\bnull\b/g, '<span class="json-null">null</span>');
}

// Console 
function consolePush(type, msg) {
  const now = new Date();
  const ts = `${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}:${String(now.getSeconds()).padStart(2,'0')}`;

  const entry = document.createElement('div');
  entry.className = 'log-entry';
  entry.innerHTML = `
    <span class="log-ts">${ts}</span>
    <span class="log-badge ${type}">${type.toUpperCase()}</span>
    <span class="log-msg ${type}">${escHtml(String(msg))}</span>
  `;

  dom.consoleLog.appendChild(entry);

  // Auto-scroll console
  dom.consoleLog.scrollTop = dom.consoleLog.scrollHeight;

  // Prune old entries
  while (dom.consoleLog.children.length > 300) {
    dom.consoleLog.removeChild(dom.consoleLog.firstChild);
  }
}

// Tabs 
function setupTabs() {
  document.querySelectorAll('.tab').forEach(btn => {
    btn.addEventListener('click', () => {
      const tabId = btn.dataset.tab;
      document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
      document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
      btn.classList.add('active');
      $(`tab-${tabId}`)?.classList.add('active');
    });
  });
}

function setupRawTabs() {
  document.querySelectorAll('.raw-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.raw-tab').forEach(t => t.classList.remove('active'));
      btn.classList.add('active');
      dom.rawRequest.hidden  = btn.dataset.raw !== 'request';
      dom.rawResponse.hidden = btn.dataset.raw !== 'response';
    });
  });
}

// Parameter sync (slider ↔ number input) 
// Expose param inputs via dom object using bracket notation
const PARAM_IDS = ['temperature', 'top_p', 'top_k', 'repeat_penalty'];

function setupParamSync() {
  PARAM_IDS.forEach(name => {
    const slider = $(`p-${name}`);
    const num    = $(`p-${name}-num`);
    if (!slider || !num) return;

    // Store references
    dom[`p_${name}`] = slider;

    slider.addEventListener('input', () => {
      num.value = slider.value;
    });
    num.addEventListener('input', () => {
      slider.value = num.value;
    });
  });

  // Plain number inputs
  dom.p_max_tokens   = $('p-max_tokens');
  dom.p_seed         = $('p-seed');
  dom.p_stop         = $('p-stop');

  // Presets
  document.querySelectorAll('.preset-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const preset = PRESETS[btn.dataset.preset];
      if (!preset) return;
      document.querySelectorAll('.preset-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      Object.entries(preset).forEach(([k, v]) => {
        const slider = $(`p-${k}`);
        const num    = $(`p-${k}-num`);
        if (slider) slider.value = v;
        if (num)    num.value = v;
      });
    });
  });
}

// Event handlers 
function setupEventHandlers() {
  dom.btnSend.addEventListener('click', () => {
    clearEmptyState();
    sendMessage();
  });

  dom.btnStop.addEventListener('click', () => {
    state.abortController?.abort();
  });

  dom.userInput.addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      clearEmptyState();
      sendMessage();
    }
  });

  dom.userInput.addEventListener('input', () => autoResizeTextarea(dom.userInput));

  dom.modelSelect.addEventListener('change', () => {
    state.model = dom.modelSelect.value;
  });

  dom.systemPrompt.addEventListener('input', () => {
    state.systemPrompt = dom.systemPrompt.value;
  });

  dom.chkMarkdown.addEventListener('change', () => {
    state.renderMarkdown = dom.chkMarkdown.checked;
  });

  dom.btnNewChat.addEventListener('click', () => {
    if (state.isGenerating) return;
    state.messages = [];
    dom.messages.innerHTML = '';
    showEmptyState();
    consolePush('sys', 'New conversation started');
    state.session.requests = 0;
    state.session.tokens = 0;
    state.session.time = 0;
    dom.sessReqs.textContent = '0';
    dom.sessTokens.textContent = '0';
    dom.sessTime.textContent = '0s';
  });

  dom.btnExport.addEventListener('click', exportConversation);

  dom.btnToggleLeft.addEventListener('click', () => {
    dom.leftPanel.classList.toggle('collapsed');
  });

  dom.btnToggleRight.addEventListener('click', () => {
    dom.rightPanel.classList.toggle('collapsed');
  });

  dom.btnClearConsole.addEventListener('click', () => {
    dom.consoleLog.innerHTML = '';
  });

  // Keyboard shortcuts
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && state.isGenerating) {
      state.abortController?.abort();
    }
    // Ctrl+L = focus input
    if ((e.ctrlKey || e.metaKey) && e.key === 'l') {
      e.preventDefault();
      dom.userInput.focus();
    }
  });

  // Chat area scroll detection
  dom.messages.addEventListener('scroll', () => {
    const threshold = 80;
    const atBottom = dom.messages.scrollHeight - dom.messages.scrollTop - dom.messages.clientHeight < threshold;
    // Could show a "scroll to bottom" indicator here
  });
}

function setGenerating(on) {
  state.isGenerating = on;
  dom.btnSend.hidden = on;
  dom.btnStop.hidden = !on;
  dom.userInput.disabled = on;
  dom.btnSend.disabled = on;
}

function scrollToBottom(onlyIfNear = false) {
  const el = dom.messages;
  if (onlyIfNear) {
    const threshold = 150;
    if (el.scrollHeight - el.scrollTop - el.clientHeight > threshold) return;
  }
  el.scrollTop = el.scrollHeight;
}

function autoResizeTextarea(el) {
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 240) + 'px';
}

// Retry 
function retryLastResponse(msgIndex) {
  if (state.isGenerating) return;
  // Remove last assistant message and re-send
  if (state.messages[msgIndex]?.role === 'assistant') {
    state.messages.splice(msgIndex, 1);
    const el = dom.messages.querySelector(`[data-index="${msgIndex}"]`);
    if (el) el.remove();
    sendMessage._retry = true;
    // Trigger with last user message content already in history
    const payload = buildPayloadFromHistory();
    if (payload) dispatchRetry(payload, msgIndex);
  }
}

async function dispatchRetry(messages, replacingIndex) {
  const assistantMsg = { role: 'assistant', content: '', ts: Date.now(), stats: null };
  state.messages.push(assistantMsg);
  const msgIndex = state.messages.length - 1;
  const msgEl = renderMessage(assistantMsg, msgIndex, true);
  const bodyEl = msgEl.querySelector('.message-body');
  bodyEl.innerHTML = '<div class="typing-dots"><span></span><span></span><span></span></div>';

  setGenerating(true);
  state.abortController = new AbortController();

  try {
    const response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: state.model,
        messages,
        temperature: parseFloat(dom.p_temperature.value),
        top_p:       parseFloat(dom.p_top_p.value),
        top_k:       parseInt(dom.p_top_k.value, 10),
        repeat_penalty: parseFloat(dom.p_repeat_penalty.value),
        max_tokens:  parseInt(dom.p_max_tokens.value, 10),
      }),
      signal: state.abortController.signal,
    });

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buf = '', fullContent = '', firstChunk = true, stats = null;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const raw = line.slice(6).trim();
        if (raw === '[DONE]') continue;
        let chunk;
        try { chunk = JSON.parse(raw); } catch (_) { continue; }
        if (chunk.__stats) { stats = chunk; continue; }
        const delta = chunk.choices?.[0]?.delta?.content || '';
        if (delta) {
          if (firstChunk) { bodyEl.innerHTML = ''; firstChunk = false; }
          fullContent += delta;
          renderStreamingContent(bodyEl, fullContent, true);
          scrollToBottom(true);
        }
      }
    }
    renderStreamingContent(bodyEl, fullContent, false);
    assistantMsg.content = fullContent;
    if (stats) { renderMessageFooter(msgEl, stats); updateStats(stats); }
  } catch (err) {
    if (err.name !== 'AbortError') {
      bodyEl.innerHTML = `<span style="color:var(--red)">${escHtml(err.message)}</span>`;
    }
  }
  setGenerating(false);
  state.abortController = null;
}

function buildPayloadFromHistory() {
  const msgs = [];
  if (state.systemPrompt.trim()) msgs.push({ role: 'system', content: state.systemPrompt.trim() });
  msgs.push(...state.messages.filter(m => m.role !== 'assistant' || state.messages.indexOf(m) < state.messages.length - 1).map(m => ({ role: m.role, content: m.content })));
  return msgs;
}

// Export 
function exportConversation() {
  const data = {
    model: state.model,
    systemPrompt: state.systemPrompt,
    params: {
      temperature: dom.p_temperature?.value,
      top_p: dom.p_top_p?.value,
      top_k: dom.p_top_k?.value,
      repeat_penalty: dom.p_repeat_penalty?.value,
      max_tokens: dom.p_max_tokens?.value,
    },
    messages: state.messages,
    exported: new Date().toISOString(),
    session: state.session,
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `lm-research-${new Date().toISOString().slice(0,19).replace(/:/g,'-')}.json`;
  a.click();
  consolePush('sys', `Exported conversation (${state.messages.length} messages)`);
}

// Boot 
init();
