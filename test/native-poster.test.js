'use strict';

process.env.TMDB_API_KEY = 'test-key';
process.env.PRIMARY_TRANSLATION_SOURCE = 'tmdb';
process.env.SHOW_POSTER_MODE = 'native';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getPosterLanguage } = require('../proxy');

test('native poster mode follows the series original language', () => {
  assert.equal(getPosterLanguage({ source: 'tmdb', originalLanguage: 'en' }), 'en');
  assert.equal(getPosterLanguage({ source: 'tmdb', originalLanguage: 'fr' }), 'fr');
  assert.equal(getPosterLanguage({ source: 'tvdb', originalLanguage: 'eng' }), 'en');
});
