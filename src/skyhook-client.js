'use strict';

const { config } = require('./config');
const { fetchWithTimeout } = require('./http-client');

const RETRYABLE_SKYHOOK_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
const RETRY_DELAYS = [250, 500];

function delay(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

function getRetryAfterMilliseconds(response) {
  const value = response.headers?.get?.('retry-after');
  if (!value) return null;

  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, Math.min(seconds * 1000, 5000));

  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, Math.min(date - Date.now(), 5000));
}

function normalizeSkyhookPath(urlPath) {
  const url = new URL(urlPath, 'https://skyhook.sonarr.tv');
  const searchMatch = url.pathname.match(/^\/v1\/tvdb\/search\/([a-z]{2,3})\/?$/);

  // SkyHook no longer serves the legacy V1 endpoints. Keep V1 for Sonarr V4,
  // but use the equivalent V2 endpoint upstream.
  if (searchMatch) {
    url.pathname = '/v2/tvdb/search';
    url.searchParams.set('language', searchMatch[1]);
  } else if (url.pathname.startsWith('/v1/tvdb/shows/')) {
    url.pathname = url.pathname.replace('/v1/tvdb/shows/', '/v2/tvdb/shows/');
  }

  return `${url.pathname}${url.search}`;
}

function classifySkyhookError(err) {
  const code = err?.cause?.code || err?.code;
  const retryableCodes = new Set([
    'EAI_AGAIN',
    'ECONNREFUSED',
    'ECONNRESET',
    'ENOTFOUND',
    'ETIMEDOUT',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_SOCKET',
  ]);

  return {
    retryable: retryableCodes.has(code),
    reason: code || 'unknown',
  };
}

async function fetchSkyhookResponse(urlPath) {
  const upstreamPath = normalizeSkyhookPath(urlPath);
  const url = `https://skyhook.sonarr.tv${upstreamPath}`;
  const deadline = Date.now() + config.skyhookMaxTotalMs;

  for (let attempt = 1; attempt <= config.skyhookMaxAttempts; attempt += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const timeoutError = new Error(`Skyhook retry deadline exceeded after ${config.skyhookMaxTotalMs}ms`);
      timeoutError.code = 'ETIMEDOUT';
      throw timeoutError;
    }

    let response;
    try {
      response = await fetchWithTimeout(url, {}, Math.min(config.skyhookTimeoutMs, remaining));
    } catch (err) {
      const classification = classifySkyhookError(err);
      if (!classification.retryable || attempt === config.skyhookMaxAttempts) throw err;
      console.warn(`Skyhook request failed (attempt ${attempt}/${config.skyhookMaxAttempts}):`, err.message);
      const retryDelay = Math.min(
        RETRY_DELAYS[attempt - 1] ?? RETRY_DELAYS.at(-1),
        Math.max(0, deadline - Date.now()),
      );
      await delay(retryDelay);
      continue;
    }

    if (response.ok || !RETRYABLE_SKYHOOK_STATUSES.has(response.status) || attempt === config.skyhookMaxAttempts) {
      return response;
    }

    const retryAfter = response.status === 429 ? getRetryAfterMilliseconds(response) : null;
    const retryDelay = retryAfter ?? RETRY_DELAYS[attempt - 1] ?? RETRY_DELAYS.at(-1);
    console.warn(`Skyhook returned ${response.status} (attempt ${attempt}/${config.skyhookMaxAttempts}), retrying in ${retryDelay}ms`);
    await delay(Math.min(retryDelay, Math.max(0, deadline - Date.now())));
  }
}

async function fetchSkyhook(urlPath) {
  const response = await fetchSkyhookResponse(urlPath);
  if (!response.ok) throw new Error(`Skyhook returned ${response.status} for ${urlPath}`);
  return response.json();
}

module.exports = {
  classifySkyhookError,
  fetchSkyhook,
  fetchSkyhookResponse,
  normalizeSkyhookPath,
};
