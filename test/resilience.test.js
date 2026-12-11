'use strict';

process.env.TVDB_API_KEY = 'test-key';
process.env.SONARR_UPSTREAM_URL = 'http://sonarr.test';
process.env.SONARR_PROXY_HOSTNAME = 'sonarr.test';
process.env.SONARR_ACTIVITY_AS_NEXT_AIRING = 'true';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  fetchSkyhook,
  fetchWithTimeout,
  buildTmdbRequest,
  selectTmdbTranslation,
  replaceMissingNextAiring,
  handleRequest,
  classifySkyhookError,
  setFetchImplementation,
} = require('../proxy');

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function request(path, host = 'skyhook.sonarr.tv') {
  return { method: 'GET', url: path, headers: { host } };
}

function responseCapture() {
  return {
    status: null,
    headers: null,
    body: '',
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
    },
    end(body = '') {
      this.body = body;
    },
  };
}

test.afterEach(() => setFetchImplementation(globalThis.fetch));

test('uses the correct TMDB authentication mode for each credential type', () => {
  const apiKeyRequest = buildTmdbRequest(
    'https://api.themoviedb.org/3/tv/123?language=es-MX',
    'a'.repeat(32),
  );
  assert.equal(apiKeyRequest.url.searchParams.get('api_key'), 'a'.repeat(32));
  assert.equal(apiKeyRequest.options.headers.Authorization, undefined);

  const tokenRequest = buildTmdbRequest(
    'https://api.themoviedb.org/3/tv/123',
    'eyJheader.payload.signature',
  );
  assert.equal(tokenRequest.url, 'https://api.themoviedb.org/3/tv/123');
  assert.equal(tokenRequest.options.headers.Authorization, 'Bearer eyJheader.payload.signature');
});

test('prefers the requested TMDB region and falls back to the language', () => {
  const translations = [
    { iso_639_1: 'es', iso_3166_1: 'MX', data: { name: 'México' } },
    { iso_639_1: 'es', iso_3166_1: 'ES', data: { name: 'España' } },
    { iso_639_1: 'en', iso_3166_1: 'US', data: { name: 'English' } },
  ];

  assert.equal(selectTmdbTranslation(translations, 'es', 'ES').data.name, 'España');
  assert.equal(selectTmdbTranslation(translations, 'es', 'AR').data.name, 'México');
  assert.equal(selectTmdbTranslation(translations, 'es').data.name, 'México');
});

test('uses lastAired as the live nextAiring fallback without changing input data', () => {
  const series = [
    { title: 'Continuing', nextAiring: '2027-01-10T20:00:00Z', lastAired: '2026-12-01T20:00:00Z' },
    { title: 'Ended recently', nextAiring: null, lastAired: '2026-12-08T20:00:00Z' },
    { title: 'No date', nextAiring: null, lastAired: null },
  ];

  const transformed = replaceMissingNextAiring(series);

  assert.equal(transformed[0].nextAiring, '2027-01-10T20:00:00Z');
  assert.equal(transformed[1].nextAiring, '2026-12-08T20:00:00Z');
  assert.equal(transformed[2].nextAiring, null);
  assert.equal(series[1].nextAiring, null);
});

test('rewrites the Sonarr series API response in the live proxy path', async () => {
  const original = [
    { id: 1, title: 'Ended recently', nextAiring: null, lastAired: '2026-12-08T20:00:00Z' },
    { id: 2, title: 'Continuing', nextAiring: '2027-01-10T20:00:00Z', lastAired: '2026-12-01T20:00:00Z' },
  ];

  setFetchImplementation(async (url) => {
    assert.equal(url.toString(), 'http://sonarr.test/api/v3/series?includeSeasonImages=true');
    return jsonResponse(original);
  });

  const res = responseCapture();
  await handleRequest(request('/api/v3/series?includeSeasonImages=true', 'sonarr.test'), res);

  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), [
    { id: 1, title: 'Ended recently', nextAiring: '2026-12-08T20:00:00Z', lastAired: '2026-12-08T20:00:00Z' },
    { id: 2, title: 'Continuing', nextAiring: '2027-01-10T20:00:00Z', lastAired: '2026-12-01T20:00:00Z' },
  ]);
});

test('rewrites the Sonarr series API response with a trailing slash', async () => {
  setFetchImplementation(async (url) => {
    assert.equal(url.toString(), 'http://sonarr.test/api/v3/series/?includeSeasonImages=true');
    return jsonResponse([{ nextAiring: null, lastAired: '2026-12-08T20:00:00Z' }]);
  });

  const res = responseCapture();
  await handleRequest(request('/api/v3/series/?includeSeasonImages=true', 'sonarr.test'), res);

  assert.equal(JSON.parse(res.body)[0].nextAiring, '2026-12-08T20:00:00Z');
});

test('forwards non-series Sonarr routes through the configured upstream', async () => {
  setFetchImplementation(async (url, options) => {
    assert.equal(url.toString(), 'http://sonarr.test/');
    assert.equal(options.method, 'GET');
    return new Response('<html>Sonarr</html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  });

  const res = responseCapture();
  await handleRequest(request('/', 'sonarr.test'), res);

  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'text/html');
  assert.equal(res.body.toString(), '<html>Sonarr</html>');
});

test('only retries known transient network errors', () => {
  assert.deepEqual(classifySkyhookError({ code: 'ECONNRESET' }), {
    retryable: true,
    reason: 'ECONNRESET',
  });
  assert.deepEqual(classifySkyhookError({ cause: { code: 'ENOTFOUND' } }), {
    retryable: true,
    reason: 'ENOTFOUND',
  });
  assert.deepEqual(classifySkyhookError(new TypeError('invalid URL')), {
    retryable: false,
    reason: 'unknown',
  });
});

test('retries transient Skyhook failures and succeeds on the third attempt', async () => {
  let attempts = 0;
  setFetchImplementation(async () => {
    attempts += 1;
    return attempts < 3 ? jsonResponse({ error: 'temporary' }, 503) : jsonResponse({ ok: true });
  });

  assert.deepEqual(await fetchSkyhook('/v2/test'), { ok: true });
  assert.equal(attempts, 3);
});

test('stops after the bounded number of Skyhook attempts', async () => {
  let attempts = 0;
  setFetchImplementation(async () => {
    attempts += 1;
    return jsonResponse({ error: 'temporary' }, 503);
  });

  await assert.rejects(() => fetchSkyhook('/v2/test'), /Skyhook returned 503/);
  assert.equal(attempts, 3);
});

test('does not retry permanent HTTP errors', async () => {
  let attempts = 0;
  setFetchImplementation(async () => {
    attempts += 1;
    return jsonResponse({ error: 'not found' }, 404);
  });

  await assert.rejects(() => fetchSkyhook('/v2/test'), /Skyhook returned 404/);
  assert.equal(attempts, 1);
});

test('respects Retry-After for rate-limited Skyhook responses', async () => {
  let attempts = 0;
  setFetchImplementation(async () => {
    attempts += 1;
    return attempts === 1
      ? jsonResponse({ error: 'rate limited' }, 429, { 'retry-after': '0' })
      : jsonResponse({ ok: true });
  });

  assert.deepEqual(await fetchSkyhook('/v2/test'), { ok: true });
  assert.equal(attempts, 2);
});

test('returns the original show when enrichment fails', async () => {
  const original = {
    tvdbId: 123,
    title: 'Original title',
    overview: 'Original overview',
    seasons: [],
    episodes: [],
  };
  setFetchImplementation(async (url) => {
    if (url.startsWith('https://skyhook.sonarr.tv/')) return jsonResponse(original);
    throw new Error('translation provider unavailable');
  });

  const res = responseCapture();
  await handleRequest(request('/v2/tvdb/shows/fra/123'), res);

  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), original);
});

test('preserves translated siblings when one episode translation fails', async () => {
  const original = {
    tvdbId: 123,
    title: 'Original show',
    overview: 'Original overview',
    seasons: [],
    episodes: [
      { tvdbId: 10, seasonNumber: 1, episodeNumber: 1, title: 'Episode one', overview: 'Overview one' },
      { tvdbId: 11, seasonNumber: 1, episodeNumber: 2, title: 'Episode two', overview: 'Overview two' },
    ],
  };

  setFetchImplementation(async (url) => {
    if (url.startsWith('https://skyhook.sonarr.tv/')) return jsonResponse(original);
    if (url.endsWith('/login')) return jsonResponse({ data: { token: 'test-token' } });
    if (url.includes('/series/123/translations/fra')) {
      return jsonResponse({ data: { name: 'Série originale', overview: 'Synopsis original' } });
    }
    if (url.endsWith('/series/123')) return jsonResponse({ data: { originalLanguage: 'eng' } });
    if (url.includes('/episodes/10/translations/fra')) {
      return jsonResponse({ data: { name: 'Épisode traduit', overview: 'Synopsis traduit' } });
    }
    if (url.includes('/episodes/11/translations/fra')) {
      throw new Error('simulated episode translation failure');
    }
    throw new Error(`Unexpected URL in test: ${url}`);
  });

  const res = responseCapture();
  await handleRequest(request('/v2/tvdb/shows/fra/123'), res);

  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body).episodes, [
    { tvdbId: 10, seasonNumber: 1, episodeNumber: 1, title: 'Episode one', overview: 'Synopsis traduit' },
    { tvdbId: 11, seasonNumber: 1, episodeNumber: 2, title: 'Episode two', overview: 'Overview two' },
  ]);
});

test('preserves translated siblings when one season translation fails', async () => {
  const original = {
    tvdbId: 123,
    title: 'Original show',
    overview: 'Original overview',
    seasons: [
      { seasonNumber: 1, name: 'Season one', overview: 'Overview one' },
      { seasonNumber: 2, name: 'Season two', overview: 'Overview two' },
    ],
    episodes: [],
  };

  setFetchImplementation(async (url) => {
    if (url.startsWith('https://skyhook.sonarr.tv/')) return jsonResponse(original);
    if (url.endsWith('/login')) return jsonResponse({ data: { token: 'test-token' } });
    if (url.includes('/series/123/translations/fra')) {
      return jsonResponse({ data: { name: 'Série originale', overview: 'Synopsis original' } });
    }
    if (url.endsWith('/series/123')) return jsonResponse({ data: { originalLanguage: 'eng' } });
    if (url.endsWith('/series/123/seasons')) {
      return jsonResponse({ data: [
        { number: 1, id: 101, type: { type: 'official' } },
        { number: 2, id: 102, type: { type: 'official' } },
      ] });
    }
    if (url.includes('/seasons/101/translations/fra')) {
      return jsonResponse({ data: { name: 'Saison traduite', overview: 'Synopsis traduit' } });
    }
    if (url.includes('/seasons/102/translations/fra')) {
      throw new Error('simulated season translation failure');
    }
    throw new Error(`Unexpected URL in test: ${url}`);
  });

  const res = responseCapture();
  await handleRequest(request('/v2/tvdb/shows/fra/123'), res);

  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body).seasons, [
    { seasonNumber: 1, name: 'Season one', overview: 'Synopsis traduit' },
    { seasonNumber: 2, name: 'Season two', overview: 'Overview two' },
  ]);
});

test('keeps search results available when one translation fails', async () => {
  const original = [
    { tvdbId: 123, title: 'First' },
    { tvdbId: 456, title: 'Second' },
  ];
  setFetchImplementation(async (url) => {
    if (url.startsWith('https://skyhook.sonarr.tv/')) return jsonResponse(original);
    throw new Error('translation provider unavailable');
  });

  const res = responseCapture();
  await handleRequest(request('/v2/tvdb/search?language=fra'), res);

  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), original);
});

test('keeps successful search translations when another result fails', async () => {
  const original = [
    { tvdbId: 123, title: 'First', overview: 'First overview' },
    { tvdbId: 456, title: 'Second', overview: 'Second overview' },
  ];
  setFetchImplementation(async (url) => {
    if (url.startsWith('https://skyhook.sonarr.tv/')) return jsonResponse(original);
    if (url.includes('/series/123/translations/fra')) {
      return jsonResponse({ data: { name: 'First translated', overview: 'First translated overview' } });
    }
    if (url.endsWith('/series/123')) return jsonResponse({ data: { originalLanguage: 'eng' } });
    if (url.includes('/series/456')) throw new Error('simulated search translation failure');
    throw new Error(`Unexpected URL in test: ${url}`);
  });

  const res = responseCapture();
  await handleRequest(request('/v2/tvdb/search?language=fra'), res);

  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), [
    { tvdbId: 123, title: 'First', overview: 'First translated overview' },
    { tvdbId: 456, title: 'Second', overview: 'Second overview' },
  ]);
});

test('aborts a fetch when its timeout expires', async () => {
  setFetchImplementation((url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => {
      const error = new Error(`aborted ${url}`);
      error.name = 'AbortError';
      reject(error);
    });
  }));

  await assert.rejects(
    () => fetchWithTimeout('https://skyhook.sonarr.tv/slow', {}, 10),
    error => error.code === 'ETIMEDOUT',
  );
});

test('keeps Skyhook errors as gateway errors', async () => {
  setFetchImplementation(async () => jsonResponse({ error: 'upstream down' }, 503));

  const res = responseCapture();
  await handleRequest(request('/v2/tvdb/shows/fra/123'), res);

  assert.equal(res.status, 502);
  assert.match(res.body, /Bad gateway/);
});
