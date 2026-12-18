'use strict';

process.env.PRIMARY_TRANSLATION_SOURCE = 'tmdb';
process.env.SECONDARY_TRANSLATION_SOURCE = '';
process.env.SHOW_TITLE_MODE = 'always';
process.env.SHOW_OVERVIEW_MODE = 'always';
process.env.SHOW_POSTER_MODE = 'never';
process.env.SONARR_UPSTREAM_URL = 'http://sonarr.test';
process.env.SONARR_PROXY_HOSTNAME = 'sonarr.test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { handleRequest, setFetchImplementation } = require('../proxy');

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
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

function v4Request(path) {
  return {
    method: 'GET',
    url: path,
    headers: { host: 'skyhook.sonarr.tv' },
  };
}

function mockSkyhook(fetchLog, response) {
  return async (url) => {
    const requestUrl = url.toString();
    fetchLog.push(requestUrl);

    if (requestUrl.startsWith('https://skyhook.sonarr.tv/')) return jsonResponse(response);
    if (requestUrl.startsWith('https://api.themoviedb.org/')) return jsonResponse({});
    throw new Error(`Unexpected request: ${requestUrl}`);
  };
}

test.afterEach(() => setFetchImplementation(globalThis.fetch));

test('translates the Sonarr V4 series detail route to SkyHook V2', async () => {
  const fetchLog = [];
  setFetchImplementation(mockSkyhook(fetchLog, {
    tvdbId: 123,
    title: 'Original title',
    overview: 'Original overview',
    seasons: [],
    episodes: [],
  }));

  const res = responseCapture();
  await handleRequest(v4Request('/v1/tvdb/shows/fra/123/standard'), res);

  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).tvdbId, 123);
  assert.ok(fetchLog.includes('https://skyhook.sonarr.tv/v2/tvdb/shows/fra/123/standard'));
});

test('translates the Sonarr V4 series search route and preserves its parameters', async () => {
  const fetchLog = [];
  setFetchImplementation(mockSkyhook(fetchLog, [{
    tvdbId: 456,
    title: 'Original title',
    images: [],
  }]));

  const res = responseCapture();
  await handleRequest(v4Request('/v1/tvdb/search/fra/?term=breaking%20bad'), res);

  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body)[0].tvdbId, 456);
  const upstreamUrl = new URL(fetchLog.find(url => url.includes('/v2/tvdb/search')));
  assert.equal(upstreamUrl.pathname, '/v2/tvdb/search');
  assert.equal(upstreamUrl.searchParams.get('language'), 'fra');
  assert.equal(upstreamUrl.searchParams.get('term'), 'breaking bad');
});
