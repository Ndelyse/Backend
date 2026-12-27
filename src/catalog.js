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
    title: isLocal ? title : (t.titleOf(details) || title),
    overview: movie.description || details.overview || 'No description available.',
    poster_path: movie.poster_url || details.poster_path || null,
    backdrop_path: details.backdrop_path || null,
    vote_average: movie.rating ? Number(movie.rating) : Number(details.vote_average || 0),
    year, country: movie.country || '', trailer_key: trailerKey,
    episodes: movie.episodes || {}, agasobanuye_episodes: movie.agasobanuye_episodes || [],
    interpreter: movie.interpreter || '', is_agasobanuye: movie.is_agasobanuye !== false,
    uploaded_at: movie.uploaded_at || movie.created_at || null,
    catalog_order: movie.catalog_order,
    slug: movie.slug || null, is_tv: mediaType === 'tv',
  };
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

module.exports = { findEmbedCatalogEntry, buildLocalTitleDetails, getAgasobanuyeMovies, enrichCuratedMovie };
