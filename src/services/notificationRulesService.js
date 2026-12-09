'use strict';

const { supabase } = require('../db/supabase');
const {
  DEFAULT_NOTIFICATION_RULES,
  NOTIFICATION_CATALOG,
} = require('../constants/notificationCatalog');

const SETTINGS_KEY = 'notification_rules_config';
const RULES_CACHE_TTL_MS = 30 * 1000;
const TEMPLATES_CACHE_TTL_MS = 30 * 1000;

let cachedRules = null;
let cachedRulesAt = 0;
let cachedTemplatesMap = null;
let cachedTemplatesAt = 0;
let catalogSyncedOnce = false;

const sanitizeRules = (raw = {}) => {
  const merged = { ...DEFAULT_NOTIFICATION_RULES, ...(raw || {}) };
  const intRange = (val, min, max, fallback) => {
    const n = Number(val);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
  };
  const intArray = (val, fallback, min = 1, max = 99) => {
    if (!Array.isArray(val) || val.length === 0) return fallback;
    const nums = val.map((x) => Math.round(Number(x))).filter((n) => Number.isFinite(n) && n >= min && n <= max);
    return nums.length > 0 ? Array.from(new Set(nums)).sort((a, b) => a - b) : fallback;
  };

  return {
    unsolicited_daily_cap: intRange(merged.unsolicited_daily_cap, 1, 20, 3),
    milestone_special_daily_cap: intRange(merged.milestone_special_daily_cap, 1, 10, 1),
    user_cooldown_minutes: intRange(merged.user_cooldown_minutes, 0, 240, 30),
    bundling_window_seconds: intRange(merged.bundling_window_seconds, 5, 300, 75),
    quiet_hours_enabled: merged.quiet_hours_enabled !== false,
    quiet_hours_start_hour: intRange(merged.quiet_hours_start_hour, 0, 23, 23),
    quiet_hours_end_hour: intRange(merged.quiet_hours_end_hour, 0, 23, 8),
    default_timezone: typeof merged.default_timezone === 'string' && merged.default_timezone.trim()
      ? merged.default_timezone.trim()
      : 'Asia/Kolkata',
    daily_love_fact_enabled: merged.daily_love_fact_enabled !== false,
    daily_love_fact_hour: intRange(merged.daily_love_fact_hour, 0, 23, 12),
    daily_love_fact_minute: intRange(merged.daily_love_fact_minute, 0, 59, 30),
    evening_play_nudge_enabled: merged.evening_play_nudge_enabled !== false,
    evening_play_nudge_hour: intRange(merged.evening_play_nudge_hour, 0, 23, 21),
    evening_play_nudge_minute: intRange(merged.evening_play_nudge_minute, 0, 59, 0),
    evening_nudge_no_repeat_days: intRange(merged.evening_nudge_no_repeat_days, 1, 30, 10),
    card_reminder_max_per_card: intRange(merged.card_reminder_max_per_card, 1, 10, 3),
    card_reminder_gap_hours: intRange(merged.card_reminder_gap_hours, 1, 48, 4),
    partner_online_cooldown_hours: intRange(merged.partner_online_cooldown_hours, 1, 24, 4),
    inactivity_enabled: merged.inactivity_enabled !== false,
    inactivity_days: intArray(merged.inactivity_days, [1, 3, 7], 1, 60),
    countdown_min_spacing_minutes: intRange(merged.countdown_min_spacing_minutes, 5, 180, 30),
    countdown_t1_steps: intArray(merged.countdown_t1_steps, [50, 80, 95], 1, 99),
    countdown_t2_steps: intArray(merged.countdown_t2_steps, [60, 90], 1, 99),
    countdown_t3_steps: intArray(merged.countdown_t3_steps, [85], 1, 99),
    card_accept_window_hours: intRange(merged.card_accept_window_hours, 1, 168, 24),
    card_complete_window_hours: intRange(merged.card_complete_window_hours, 1, 336, 48),
    card_confirm_window_hours: intRange(merged.card_confirm_window_hours, 1, 168, 24),
    card_deflect_window_hours: intRange(merged.card_deflect_window_hours, 1, 168, 24),
    partner_join_window_hours: intRange(merged.partner_join_window_hours, 1, 168, 48),
  };
};

const getNotificationRules = async (forceRefresh = false) => {
  if (!forceRefresh && cachedRules && Date.now() - cachedRulesAt < RULES_CACHE_TTL_MS) {
    return cachedRules;
  }

  try {
    const { data: row } = await supabase
      .from('game_settings')
      .select('setting_value')
      .eq('setting_key', SETTINGS_KEY)
      .maybeSingle();

    let parsed = {};
    if (row?.setting_value) {
      parsed = typeof row.setting_value === 'string'
        ? JSON.parse(row.setting_value)
        : row.setting_value;
    }
    cachedRules = sanitizeRules(parsed);
    cachedRulesAt = Date.now();
    return cachedRules;
  } catch (err) {
    console.warn('[NotificationRules] Failed to load from DB, using defaults:', err.message);
    return { ...DEFAULT_NOTIFICATION_RULES };
  }
};

const updateNotificationRules = async (updates = {}) => {
  const current = await getNotificationRules(true);
  const next = sanitizeRules({ ...current, ...(updates || {}) });

  const { error } = await supabase
    .from('game_settings')
    .upsert([{
      setting_key: SETTINGS_KEY,
      setting_value: next,
      description: 'Admin-editable Notification v3.0 timelines, quiet hours, caps, bundling & countdown settings',
      updated_at: new Date().toISOString(),
    }], { onConflict: 'setting_key' });

  if (error) throw error;
  cachedRules = next;
  cachedRulesAt = Date.now();
  return next;
};

/**
 * Ensure all Spec v3.0 notification types exist in `notification_templates`
 * so Admin Panel can inspect, edit copy, and enable/disable every single type.
 */
const syncCatalogTemplatesToDb = async () => {
  if (catalogSyncedOnce) return;
  try {
    const rows = Object.entries(NOTIFICATION_CATALOG).map(([type, def]) => ({
      type,
      title: def.title || type,
      body: (def.phrases && def.phrases[0]) || 'Custom notification message',
      is_enabled: true,
    }));

    const { error } = await supabase
      .from('notification_templates')
      .upsert(rows, { onConflict: 'type', ignoreDuplicates: true });

    if (!error) {
      catalogSyncedOnce = true;
      cachedTemplatesMap = null;
    }
  } catch (err) {
    console.warn('[NotificationRules] Template sync skipped:', err.message);
  }
};

const getTemplatesMap = async (forceRefresh = false) => {
  if (!forceRefresh && cachedTemplatesMap && Date.now() - cachedTemplatesAt < TEMPLATES_CACHE_TTL_MS) {
    return cachedTemplatesMap;
  }

  try {
    await syncCatalogTemplatesToDb();
    const { data, error } = await supabase
      .from('notification_templates')
      .select('id, type, title, body, is_enabled');

    if (error) return cachedTemplatesMap || new Map();

    const map = new Map();
    (data || []).forEach((t) => map.set(t.type, t));
    cachedTemplatesMap = map;
    cachedTemplatesAt = Date.now();
    return map;
  } catch {
    return new Map();
  }
};

const invalidateTemplatesCache = () => {
  cachedTemplatesMap = null;
  cachedTemplatesAt = 0;
};

module.exports = {
  SETTINGS_KEY,
  sanitizeRules,
  getNotificationRules,
  updateNotificationRules,
  syncCatalogTemplatesToDb,
  getTemplatesMap,
  invalidateTemplatesCache,
};
