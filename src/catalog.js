'use strict';
// Curated/local catalog service — port of CatalogService.php.
const store = require('./store');
const t = require('./tmdb');

const loadEmbedCatalog = () => store.readCatalog();

async function findEmbedCatalogEntry(tmdbId, mediaType) {
  const want = (mediaType === 'tv' ? 'tv' : 'movie') + ':' + tmdbId;
  let found = null;
  for (const [slug, e] of await loadEmbedCatalog()) {
    if ((e.media_type || 'movie') + ':' + (parseInt(e.tmdb_id || 0, 10) || 0) === want) found = { ...e, slug }; // last wins, like PHP index
  }
  return found;
}

function normalizeTitle(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
}

function hasVideoSource(entry) {
  return Object.values(entry.episodes || {}).some((url) => String(url || '').trim())
    || (Array.isArray(entry.agasobanuye_episodes)
      && entry.agasobanuye_episodes.some((episode) => String(episode.video_url || '').trim()));
}

function isDubbedEntry(entry) {
  return entry.is_agasobanuye !== false && hasVideoSource(entry);
}

async function findTitleCounterpart({ title, mediaType, isAgasobanuye, year, currentTmdbId }) {
  const titleKey = normalizeTitle(title);
  if (!titleKey) return null;
  const targetYear = Number.parseInt(String(year || ''), 10) || 0;
  const targetId = Number.parseInt(String(currentTmdbId || ''), 10) || 0;
  const matches = [];

  for (const [slug, entry] of await loadEmbedCatalog()) {
    if ((entry.media_type === 'tv' ? 'tv' : 'movie') !== mediaType) continue;
    if (isDubbedEntry(entry) === isAgasobanuye) continue;
    const sameTitle = normalizeTitle(entry.title) === titleKey;
    const sameId = targetId > 0 && Number(entry.tmdb_id) === targetId;
    if (!sameTitle && !sameId) continue;

    const hasPlayableSource = hasVideoSource(entry)
      || ((entry.source || 'tmdb') !== 'local' && Number(entry.tmdb_id) > 0);
    if (!hasPlayableSource) continue;

    const entryYear = Number.parseInt(String(entry.year || ''), 10) || 0;
    matches.push({
      slug,
      id: Number(entry.tmdb_id) || store.syntheticId(slug),
      yearDistance: targetYear && entryYear ? Math.abs(targetYear - entryYear) : Number.MAX_SAFE_INTEGER,
    });
  }

  matches.sort((a, b) => a.yearDistance - b.yearDistance);
  if (matches.length) return matches[0];
  if (!isAgasobanuye) return null;

  let search;
  try {
    search = await t.searchTitles(mediaType, title, 1);
  } catch (error) {
    console.warn('Could not search TMDB for the original version:', error.message);
    return null;
  }
  const tmdbMatches = (search.results || [])
    .filter((item) => normalizeTitle(t.titleOf(item)) === titleKey)
    .map((item) => {
      const itemYear = Number.parseInt(t.yearOf(item), 10) || 0;
      const hasPlayer = t.vidsrcEmbedUrls(
        Number(item.id), mediaType,
        mediaType === 'tv' ? 1 : null, mediaType === 'tv' ? 1 : null,
      ).length > 0;
      return {
        id: Number(item.id),
        yearDistance: targetYear && itemYear ? Math.abs(targetYear - itemYear) : Number.MAX_SAFE_INTEGER,
        hasPlayer,
      };
    })
    .filter((item) => item.id > 0 && item.hasPlayer)
    .sort((a, b) => a.yearDistance - b.yearDistance);
  return tmdbMatches[0] || null;
}

async function getAgasobanuyeData() {
  const grouped = new Map();
  let catalogOrder = 0;
  for (const [slug, e] of await loadEmbedCatalog()) {
    const g = e.genre || 'Other';
    if (!grouped.has(g)) grouped.set(g, []);
    grouped.get(g).push({ ...e, slug, catalog_order: catalogOrder });
    catalogOrder += 1;
  }
  return grouped;
}

function buildLocalTitleDetails(entry, id, mediaType) {
  const title = entry.title || 'Untitled';
  const year = String(entry.year ?? '').trim();
  const genre = String(entry.genre ?? '').trim();
  return {
    id, title, name: title, media_type: mediaType,
    overview: entry.description || 'No description available.',
    poster_path: entry.poster_url || null, backdrop_path: null,
    vote_average: Number(entry.rating || 0),
    release_date: mediaType === 'movie' && year ? year + '-01-01' : '',
    first_air_date: mediaType === 'tv' && year ? year + '-01-01' : '',
    original_language: 'en',
    genres: genre ? [{ id: 0, name: genre }] : [],
    production_countries: entry.country ? [{ name: entry.country }] : [],
    videos: { results: [] }, credits: { cast: [] }, similar: { results: [] },
  };
}

async function enrichCuratedMovie(movie) {
  const tmdbId = parseInt(movie.tmdb_id || 0, 10) || 0;
  const mediaType = movie.media_type === 'tv' ? 'tv' : 'movie';
  const title = movie.title || 'Untitled';
  const isLocal = (movie.source || 'tmdb') === 'local';
  let details;
  if (isLocal) details = buildLocalTitleDetails(movie, tmdbId, mediaType);
  else {
    details = tmdbId > 0 ? await t.fetchFromTMDB(`/${mediaType}/${tmdbId}`, { language: 'en-US', append_to_response: 'videos' }) : null;
    if (!details || !details.id) {
      details = { id: tmdbId, title, name: title, overview: 'Synopsis will be available soon.', poster_path: null, backdrop_path: null,
        vote_average: 0, release_date: '', first_air_date: '', original_language: 'en', videos: { results: [] } };
    }
  }
  const trailerKey = isLocal ? null : t.getTrailerKey(details);
  let year = '';
  const d = details.release_date || details.first_air_date;
  if (d && !isNaN(new Date(d))) year = String(new Date(d).getUTCFullYear());
  if (year === '' && movie.year) year = String(movie.year);
  return {
    id: tmdbId, tmdb_id: tmdbId, media_type: mediaType,
    source: movie.source || 'tmdb',
    title: isLocal ? title : (t.titleOf(details) || title),
    overview: movie.description || details.overview || 'No description available.',
    poster_path: movie.poster_url || details.poster_path || null,
    backdrop_path: details.backdrop_path || null,
    vote_average: movie.rating ? Number(movie.rating) : Number(details.vote_average || 0),
    year, country: movie.country || '', genre: movie.genre || '', genre_name: movie.genre || '', trailer_key: trailerKey,
    episodes: movie.episodes || {}, agasobanuye_episodes: movie.agasobanuye_episodes || [],
    interpreter: movie.interpreter || '', is_agasobanuye: movie.is_agasobanuye !== false,
    uploaded_at: movie.uploaded_at || movie.created_at || null,
    catalog_order: movie.catalog_order,
    slug: movie.slug || null, is_tv: mediaType === 'tv',
  };
}

async function getLocalCatalogTitles(mediaType) {
  const entries = [...await loadEmbedCatalog()]
    .filter(([, movie]) => (movie.media_type === 'tv' ? 'tv' : 'movie') === mediaType
      && movie.source === 'local');
  return Promise.all(entries.map(async ([slug, movie], catalogOrder) => {
    const item = await enrichCuratedMovie({ ...movie, slug, catalog_order: catalogOrder });
    return {
      ...item,
      poster_url: t.getPosterUrl(item.poster_path || null),
      watch_url: t.watchUrl({ id: item.id }, mediaType),
    };
  }));
}

async function getAgasobanuyeMovies() {
  const out = [];
  for (const [genre, movies] of await getAgasobanuyeData()) {
    const dubbedMovies = movies.filter((movie) => {
      if (movie.is_agasobanuye === false) return false;
      if (Array.isArray(movie.agasobanuye_episodes) && movie.agasobanuye_episodes.some((episode) => episode.video_url)) return true;
      return Object.values(movie.episodes || {}).some((url) => String(url || '').trim());
    });
    out.push([genre, await Promise.all(dubbedMovies.map(enrichCuratedMovie))]);
  }
  return out; // ordered [genre, items[]]
}

module.exports = {
  findEmbedCatalogEntry, findTitleCounterpart, buildLocalTitleDetails,
  getAgasobanuyeMovies, getLocalCatalogTitles, enrichCuratedMovie,
};
