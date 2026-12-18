'use strict';

const { config } = require('./config');

let fetchImplementation = globalThis.fetch;

function setFetchImplementation(fetchFn) {
  if (typeof fetchFn !== 'function') throw new TypeError('fetch implementation must be a function');
  fetchImplementation = fetchFn;
}

function getFetchImplementation() {
  return fetchImplementation;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = config.skyhookTimeoutMs) {
  if (timeoutMs == null) return fetchImplementation(url, options);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetchImplementation(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err.name === 'AbortError') {
      const timeoutError = new Error(`Request timed out after ${timeoutMs}ms`);
      timeoutError.code = 'ETIMEDOUT';
      throw timeoutError;
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = {
  fetchWithTimeout,
  getFetchImplementation,
  setFetchImplementation,
};
