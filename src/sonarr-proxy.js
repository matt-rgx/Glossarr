'use strict';

const http = require('http');

const { config } = require('./config');
const { fetchWithTimeout } = require('./http-client');

function replaceMissingNextAiring(series) {
  if (!Array.isArray(series)) return series;

  return series.map(item => {
    if (item && item.nextAiring == null && item.lastAired != null) {
      return { ...item, nextAiring: item.lastAired };
    }
    return item;
  });
}

function replaceMissingNextAiringDeep(value) {
  if (Array.isArray(value)) return value.map(replaceMissingNextAiringDeep);
  if (!value || typeof value !== 'object') return value;

  const transformed = Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, replaceMissingNextAiringDeep(child)]),
  );
  if (transformed.nextAiring == null && transformed.lastAired != null) {
    transformed.nextAiring = transformed.lastAired;
  }
  return transformed;
}

function isSonarrProxyRequest(req) {
  if (!config.sonarrUpstreamUrl) return false;
  if (!config.sonarrProxyHostname) return true;

  const hostname = String(req.headers?.host || '').split(':')[0].toLowerCase();
  return hostname === config.sonarrProxyHostname.toLowerCase();
}

function handleSonarrUpgrade(req, socket, head) {
  if (!isSonarrProxyRequest(req) || !req.url?.startsWith('/signalr/')) return false;

  const upstreamUrl = new URL(req.url, config.sonarrUpstreamUrl);
  const headers = { ...req.headers, host: upstreamUrl.host };
  delete headers.connection;
  // Node only emits an upgrade request when both headers are present. The
  // incoming Connection header is removed above to avoid forwarding hop-by-hop
  // values blindly, so restore the WebSocket handshake explicitly.
  headers.connection = 'Upgrade';
  headers.upgrade = req.headers?.upgrade || 'websocket';
  if (config.sonarrApiKey) headers['x-api-key'] = config.sonarrApiKey;
  if (req.headers?.host) headers['x-forwarded-host'] = req.headers.host;
  headers['x-forwarded-proto'] = req.headers?.['x-forwarded-proto'] || 'https';

  const upstreamRequest = http.request(upstreamUrl, {
    method: req.method,
    headers,
  });

  upstreamRequest.on('upgrade', (upstreamResponse, upstreamSocket, upstreamHead) => {
    const statusLine = `HTTP/1.1 ${upstreamResponse.statusCode} ${upstreamResponse.statusMessage || ''}\r\n`;
    const responseHeaders = Object.entries(upstreamResponse.headers)
      .flatMap(([name, value]) => (Array.isArray(value) ? value.map(item => `${name}: ${item}`) : [`${name}: ${value}`]))
      .join('\r\n');
    socket.write(`${statusLine}${responseHeaders}\r\n\r\n`);
    if (upstreamHead.length > 0) socket.write(upstreamHead);
    upstreamSocket.pipe(socket);
    socket.pipe(upstreamSocket);
  });

  upstreamRequest.on('response', (upstreamResponse) => {
    socket.write(`HTTP/1.1 ${upstreamResponse.statusCode} ${upstreamResponse.statusMessage || ''}\r\n`);
    for (const [name, value] of Object.entries(upstreamResponse.headers)) {
      socket.write(`${name}: ${Array.isArray(value) ? value.join(', ') : value}\r\n`);
    }
    socket.write('\r\n');
    upstreamResponse.pipe(socket);
  });

  upstreamRequest.on('error', () => socket.destroy());
  socket.on('error', () => upstreamRequest.destroy());
  upstreamRequest.end(head);
  return true;
}

async function handleSonarrSeries(req, res, url, enrichSeries = null) {
  const seriesPath = url.pathname.replace(/\/+$/, '');
  const isSeriesEndpoint = seriesPath === '/api/v3/series'
    || /^\/api\/v3\/series\/\d+$/.test(seriesPath);
  if (!isSonarrProxyRequest(req) || req.method !== 'GET' || !isSeriesEndpoint) {
    return false;
  }

  const upstreamUrl = new URL(url.pathname + url.search, config.sonarrUpstreamUrl);
  const headers = {};
  if (config.sonarrApiKey) headers['X-Api-Key'] = config.sonarrApiKey;

  const upstream = await fetchWithTimeout(upstreamUrl, { headers }, config.sonarrTimeoutMs);
  const contentType = upstream.headers.get('content-type') || 'application/json';
  let body = await upstream.text();

  if (config.sonarrActivityAsNextAiring && upstream.ok && contentType.includes('json')) {
    try {
      let series = replaceMissingNextAiring(JSON.parse(body));
      if (enrichSeries) series = await enrichSeries(series);
      body = JSON.stringify(series);
    } catch (err) {
      console.warn('Sonarr series response is not valid JSON:', err.message);
    }
  }

  res.writeHead(upstream.status, {
    'Content-Type': contentType,
    // Artwork metadata is rewritten by Glossarr and can change with its runtime
    // configuration; do not retain stale transformed series responses.
    'Cache-Control': 'no-store, max-age=0',
    Pragma: 'no-cache',
  });
  res.end(body);
  return true;
}

async function handleSonarrProxy(req, res, url) {
  if (!isSonarrProxyRequest(req) || url.pathname === '/health') return false;

  const upstreamUrl = new URL(url.pathname + url.search, config.sonarrUpstreamUrl);
  const isSignalR = url.pathname.startsWith('/signalr/');
  const headers = { ...req.headers };
  delete headers.host;
  delete headers.connection;
  if (config.sonarrApiKey) headers['x-api-key'] = config.sonarrApiKey;
  if (req.headers?.host) {
    headers.host = req.headers.host;
    headers['x-forwarded-host'] = req.headers.host;
  }
  headers['x-forwarded-proto'] = req.headers?.['x-forwarded-proto'] || (req.socket?.encrypted ? 'https' : 'http');

  const options = { method: req.method, headers, redirect: 'manual' };
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    options.body = req;
    options.duplex = 'half';
  }

  // SignalR owns the lifetime of its long-poll; a fixed proxy timeout breaks
  // Sonarr's refresh notifications. Other Sonarr requests stay bounded.
  const upstream = await fetchWithTimeout(
    upstreamUrl,
    options,
    isSignalR ? null : config.sonarrTimeoutMs,
  );
  let responseBody = Buffer.from(await upstream.arrayBuffer());
  const contentType = upstream.headers.get('content-type') || '';
  if (!isSignalR && config.sonarrActivityAsNextAiring && upstream.ok && contentType.includes('json')) {
    try {
      responseBody = Buffer.from(JSON.stringify(replaceMissingNextAiringDeep(JSON.parse(responseBody.toString()))));
    } catch (err) {
      console.warn('Sonarr JSON response could not be transformed:', err.message);
    }
  }

  const responseHeaders = {};
  upstream.headers.forEach((value, key) => {
    if (!['connection', 'content-encoding', 'content-length', 'transfer-encoding'].includes(key)) {
      responseHeaders[key] = value;
    }
  });
  const location = upstream.headers.get('location');
  if (location && req.headers?.host) {
    const target = new URL(location, upstreamUrl);
    const protocol = req.headers['x-forwarded-proto'] || (req.socket?.encrypted ? 'https' : 'http');
    responseHeaders.location = `${protocol}://${req.headers.host}${target.pathname}${target.search}${target.hash}`;
  }

  res.writeHead(upstream.status, responseHeaders);
  res.end(responseBody);
  return true;
}

module.exports = {
  handleSonarrProxy,
  handleSonarrSeries,
  handleSonarrUpgrade,
  isSonarrProxyRequest,
  replaceMissingNextAiring,
  replaceMissingNextAiringDeep,
};
