const { createClient } = require('@supabase/supabase-js');
const { env } = require('../config/env');

// Hard 10s timeout on every Supabase request: a hung DB query must fail fast
// instead of holding its connection forever and starving the pool.
const fetchWithTimeout = (url, options = {}) => {
  const timeoutSignal = AbortSignal.timeout(10000);
  const signal =
    options.signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;
  return fetch(url, { ...options, signal });
};

// Initialize Supabase client using Service Role key for backend operations (bypasses RLS)
const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
  global: { fetch: fetchWithTimeout },
});

module.exports = { supabase };
