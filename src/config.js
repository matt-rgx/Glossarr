'use strict';

const config = {
  language: process.env.LANGUAGE || 'fra',
  tvdbApiKey: process.env.TVDB_API_KEY,
  tmdbApiKey: process.env.TMDB_API_KEY,
  tmdbRegion: (process.env.TMDB_REGION || '').trim().toUpperCase() || null,
  primarySource: process.env.PRIMARY_TRANSLATION_SOURCE || 'tmdb',
  secondarySource: process.env.SECONDARY_TRANSLATION_SOURCE || 'tvdb',
  showTitleMode: process.env.SHOW_TITLE_MODE || 'native',
  showOverviewMode: process.env.SHOW_OVERVIEW_MODE || 'always',
  showPosterMode: process.env.SHOW_POSTER_MODE || 'never',
  seasonTitleMode: process.env.SEASON_TITLE_MODE || 'native',
  seasonOverviewMode: process.env.SEASON_OVERVIEW_MODE || 'always',
  episodeTitleMode: process.env.EPISODE_TITLE_MODE || 'native',
  episodeOverviewMode: process.env.EPISODE_OVERVIEW_MODE || 'always',
  showTitlePlaceholderFallback: process.env.SHOW_TITLE_PLACEHOLDER_FALLBACK === 'true',
  showOverviewPlaceholderFallback: process.env.SHOW_OVERVIEW_PLACEHOLDER_FALLBACK === 'true',
  seasonTitlePlaceholderFallback: process.env.SEASON_TITLE_PLACEHOLDER_FALLBACK === 'true',
  seasonOverviewPlaceholderFallback: process.env.SEASON_OVERVIEW_PLACEHOLDER_FALLBACK === 'true',
  episodeTitlePlaceholderFallback: process.env.EPISODE_TITLE_PLACEHOLDER_FALLBACK === 'true',
  episodeOverviewPlaceholderFallback: process.env.EPISODE_OVERVIEW_PLACEHOLDER_FALLBACK === 'true',
  placeholderValues: new Set((process.env.PLACEHOLDER_VALUES || 'TBA,TBD')
    .split(',')
    .map(value => value.trim().toLowerCase())
    .filter(Boolean)),
  certDir: process.env.CERT_DIR,
  animePrimarySource: process.env.ANIME_PRIMARY_SOURCE || null,
  animeSecondarySource: process.env.ANIME_SECONDARY_SOURCE || null,
  animeLanguage: process.env.ANIME_LANGUAGE || null,
  skyhookTimeoutMs: parseInt(process.env.SKYHOOK_TIMEOUT_MS, 10) || 5000,
  skyhookMaxAttempts: parseInt(process.env.SKYHOOK_MAX_ATTEMPTS, 10) || 3,
  skyhookMaxTotalMs: parseInt(process.env.SKYHOOK_MAX_TOTAL_MS, 10) || 10000,
  translationMaxConcurrency: parseInt(process.env.TRANSLATION_MAX_CONCURRENCY, 10) || 8,
  sonarrUpstreamUrl: process.env.SONARR_UPSTREAM_URL || null,
  sonarrApiKey: process.env.SONARR_API_KEY || null,
  sonarrTimeoutMs: parseInt(process.env.SONARR_TIMEOUT_MS, 10) || 5000,
  sonarrActivityAsNextAiring: process.env.SONARR_ACTIVITY_AS_NEXT_AIRING === 'true',
  sonarrProxyHostname: process.env.SONARR_PROXY_HOSTNAME || null,
  portHttp: 3000,
  portHttps: parseInt(process.env.GLOSSARR_PORT, 10) || 3443,
};

const VALID_ANIME_SOURCES = ['anilist', 'kitsu'];
const VALID_POSTER_MODES = ['always', 'native', 'never'];

function validateConfiguration() {
  const needsTvdb = config.primarySource === 'tvdb' || config.secondarySource === 'tvdb';
  const needsTmdb = config.primarySource === 'tmdb'
    || config.secondarySource === 'tmdb'
    || config.showPosterMode !== 'never';

  if (needsTvdb && !config.tvdbApiKey) {
    throw new Error('TVDB_API_KEY is required when TRANSLATION_SOURCE includes tvdb');
  }
  if (needsTmdb && !config.tmdbApiKey) {
    throw new Error('TMDB_API_KEY is required when TRANSLATION_SOURCE includes tmdb');
  }
  if (config.animePrimarySource && !VALID_ANIME_SOURCES.includes(config.animePrimarySource)) {
    throw new Error(`Invalid ANIME_PRIMARY_SOURCE: "${config.animePrimarySource}". Valid values: ${VALID_ANIME_SOURCES.join(', ')}`);
  }
  if (config.animeSecondarySource && !VALID_ANIME_SOURCES.includes(config.animeSecondarySource)) {
    throw new Error(`Invalid ANIME_SECONDARY_SOURCE: "${config.animeSecondarySource}". Valid values: ${VALID_ANIME_SOURCES.join(', ')}`);
  }
  if (!VALID_POSTER_MODES.includes(config.showPosterMode)) {
    throw new Error(`Invalid SHOW_POSTER_MODE: "${config.showPosterMode}". Valid values: ${VALID_POSTER_MODES.join(', ')}`);
  }
  if (config.sonarrProxyHostname && !/^[A-Za-z0-9.-]+$/.test(config.sonarrProxyHostname)) {
    throw new Error('SONARR_PROXY_HOSTNAME must contain only letters, numbers, dots, and hyphens');
  }
  if (config.tmdbRegion && !/^[A-Z]{2}$/.test(config.tmdbRegion)) {
    throw new Error('TMDB_REGION must be a two-letter ISO 3166-1 alpha-2 code');
  }
}

module.exports = { config, validateConfiguration };
