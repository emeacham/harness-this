// LM Studio Research UI — Proxy Server
// Serves the frontend and proxies all API calls to LM Studio,
// broadcasting real-time events to all connected debug clients.

const express = require('express');
const path = require('path');

const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);

// LM Studio location — override via env vars
let LM_HOST = process.env.LM_HOST || 'localhost';
let LM_PORT = process.env.LM_PORT || '1234';
const lmBase = () => `http://${LM_HOST}:${LM_PORT}`;

app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ─── Event broadcast to all connected debug-console clients 
const debugClients = new Set();

function broadcast(type, data) {
  const payload = `data: ${JSON.stringify({ ts: Date.now(), type, ...data })}\n\n`;
  for (const res of debugClients) {
    try { res.write(payload); } catch (_) { debugClients.delete(res); }
  }
}

// SSE endpoint — debug console connects here for live server events
app.get('/api/events/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  // Heartbeat so the connection doesn't time out
  const hb = setInterval(() => {
    try { res.write(': ping\n\n'); } catch (_) { clearInterval(hb); }
  }, 20_000);

  debugClients.add(res);
  broadcast('sys', { msg: `Client connected (total: ${debugClients.size})` });

  req.on('close', () => {
    clearInterval(hb);
    debugClients.delete(res);
    broadcast('sys', { msg: `Client disconnected (total: ${debugClients.size})` });
  });
});

// Models 
app.get('/api/models', async (req, res) => {
  broadcast('req', { method: 'GET', path: '/v1/models', upstream: lmBase() });
  try {
    const r = await fetch(`${lmBase()}/v1/models`);
    const body = await r.json();
    broadcast('res', { status: r.status, count: body.data?.length ?? 0 });
    res.json(body);
  } catch (err) {
    broadcast('err', { msg: err.message });
    res.status(502).json({ error: 'Cannot reach LM Studio', detail: err.message });
  }
});

// Chat completions (streaming proxy) 
app.post('/api/chat', async (req, res) => {
  const { messages, model, ...params } = req.body;

  broadcast('req', {
    method: 'POST',
    path: '/v1/chat/completions',
    model,
    messages: messages?.length ?? 0,
    params: Object.keys(params),
  });

  const upstreamBody = JSON.stringify({
    model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    ...params,
  });

  const ac = new AbortController();
  req.on('close', () => { if (!res.writableEnded) ac.abort(); });

  let upstream;
  try {
    upstream = await fetch(`${lmBase()}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: upstreamBody,
      signal: ac.signal,
    });
  } catch (err) {
    if (err.name === 'AbortError') return;
    broadcast('err', { msg: err.message });
    return res.status(502).json({ error: 'Cannot reach LM Studio', detail: err.message });
  }

  if (!upstream.ok) {
    const errText = await upstream.text().catch(() => '');
    broadcast('err', { status: upstream.status, body: errText.slice(0, 200) });
    return res.status(upstream.status).json({ error: errText });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  broadcast('res', { status: upstream.status, streaming: true });

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let chunks = 0;
  let startTime = Date.now();
  let firstChunkTime = null;
  let usage = null;
  let finishReason = null;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop(); // hold incomplete line

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const raw = line.slice(6).trim();
        if (raw === '[DONE]') continue;

        try {
          const chunk = JSON.parse(raw);
          const delta = chunk.choices?.[0]?.delta?.content;
          const fr = chunk.choices?.[0]?.finish_reason;
          if (delta) {
            chunks++;
            if (!firstChunkTime) firstChunkTime = Date.now();
          }
          if (fr) finishReason = fr;
          if (chunk.usage) usage = chunk.usage;
          res.write(`data: ${raw}\n\n`);
        } catch (_) {
          res.write(`data: ${raw}\n\n`); // relay even if we can't parse it
        }
      }
    }
  } catch (err) {
    if (err.name !== 'AbortError') {
      broadcast('err', { msg: err.message });
    }
  }

  // Inject stats chunk before DONE so the client can display them
  const elapsed = Date.now() - startTime;
  const ttft = firstChunkTime ? firstChunkTime - startTime : null;
  const stats = {
    streamChunks: chunks,
    promptTokens: usage?.prompt_tokens ?? null,
    completionTokens: usage?.completion_tokens ?? null,
    totalTokens: usage?.total_tokens ?? null,
    elapsed,
    ttft,
    tokensPerSec: usage?.completion_tokens
      ? Math.round((usage.completion_tokens / (elapsed - (ttft ?? 0))) * 1000)
      : ttft !== null
        ? Math.round((chunks / (elapsed - ttft)) * 1000)
        : null,
    finishReason: finishReason ?? 'unknown',
    model,
  };

  res.write(`data: ${JSON.stringify({ __stats: true, ...stats })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();

  broadcast('stat', stats);
});

//  Server config (readable by frontend) 
app.get('/api/config', (req, res) => {
  res.json({ lmBase: lmBase(), port: PORT });
});

//  Start 
app.listen(PORT, '0.0.0.0', () => {
  console.log(`\n  LM Studio Research UI`);
  console.log(`  ─────────────────────────────────────`);
  console.log(`  UI:        http://0.0.0.0:${PORT}`);
  console.log(`  LM Studio: ${lmBase()}`);
  console.log(`\n  Override: LM_HOST=... LM_PORT=... PORT=...`);
  console.log(`  Node:      ${process.version}\n`);
});
