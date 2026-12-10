const { supabase } = require('../db/supabase');

// ── In-memory cache for master card lists ──────────────────────────────────
// These lists change rarely (admin edits) but are requested by every client
// on every deck load (~417KB payload). Caching for 60s with single-flight
// coalescing prevents a concurrent burst from hammering the DB with N
// identical queries. Admin mutations call clearCardsCache() for instant
// reflection; the TTL is the safety net (max staleness 60s).
const CARDS_CACHE_TTL_MS = 60 * 1000;
const cardsCache = { data: null, expiresAt: 0, promise: null };
const catalogCache = { data: null, expiresAt: 0, promise: null };
const categoriesCache = { data: null, expiresAt: 0, promise: null };

function getCachedEntry(cache, loader, buildJson) {
  const now = Date.now();
  if (cache.data && cache.expiresAt > now) {
    if (buildJson && !cache.json) cache.json = buildJson(cache.data);
    return Promise.resolve(cache);
  }
  if (cache.promise) return cache.promise;
  cache.promise = (async () => {
    try {
      const data = await loader();
      cache.data = data;
      cache.json = buildJson ? buildJson(data) : null;
      cache.expiresAt = Date.now() + CARDS_CACHE_TTL_MS;
      return cache;
    } finally {
      cache.promise = null;
    }
  })();
  return cache.promise;
}

const getCached = async (cache, loader) => (await getCachedEntry(cache, loader, null)).data;

const clearCardsCache = () => {
  for (const cache of [cardsCache, catalogCache, categoriesCache]) {
    cache.data = null;
    cache.json = null;
    cache.expiresAt = 0;
  }
};

const fetchAllCardsFromDb = async () => {
  const { data, error } = await supabase
    .from('cards')
    .select(`
      id,
      name,
      power_description,
      card_type,
      image_url,
      attributes,
      is_wildcard,
      category_id,
      card_categories (
        id,
        name,
        theme_color,
        icon_url
      )
    `)
    .eq('is_active', true)
    .is('deflect_action', null)
    .order('created_at', { ascending: true });

  if (error) {
    const err = new Error(error.message);
    err.status = 500;
    throw err;
  }

  return data;
};

const getAllCards = async () => getCached(cardsCache, fetchAllCardsFromDb);

const getAllCardsJson = async () =>
  (await getCachedEntry(cardsCache, fetchAllCardsFromDb, (d) => JSON.stringify({ status: 'success', data: { cards: d } }))).json;

const fetchCatalogFromDb = async () => {
  // Fetch active categories and their nested active cards using Supabase relationships
  const { data, error } = await supabase
    .from('card_categories')
    .select(`
      id,
      name,
      description,
      theme_color,
      icon_url,
      cards (
        id,
        name,
        power_description,
        card_type,
        image_url,
        attributes
      )
    `)
    .eq('is_active', true)
    .neq('name', 'Deflect Cards')
    .eq('cards.is_active', true)
    .is('cards.deflect_action', null)
    .order('order_index', { ascending: true });

  if (error) {
    const err = new Error(error.message);
    err.status = 500;
    throw err;
  }

  return data;
};

const getCatalog = async () => getCached(catalogCache, fetchCatalogFromDb);

const getCatalogJson = async () =>
  (await getCachedEntry(catalogCache, fetchCatalogFromDb, (d) => JSON.stringify({ status: 'success', data: { catalog: d } }))).json;

const fetchCategoriesFromDb = async () => {
  const { data, error } = await supabase
    .from('card_categories')
    .select('id, name, description, theme_color, icon_url, order_index')
    .eq('is_active', true)
    .order('order_index', { ascending: true });

  if (error) {
    const err = new Error(error.message);
    err.status = 500;
    throw err;
  }

  return data;
};

const getCategories = async () => getCached(categoriesCache, fetchCategoriesFromDb);

const getCategoriesJson = async () =>
  (await getCachedEntry(categoriesCache, fetchCategoriesFromDb, (d) => JSON.stringify({ status: 'success', data: { categories: d } }))).json;

module.exports = {
  getCatalog,
  getAllCards,
  getCategories,
  getAllCardsJson,
  getCatalogJson,
  getCategoriesJson,
  clearCardsCache,
};
