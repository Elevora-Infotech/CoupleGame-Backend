'use strict';
/**
 * @file   notificationService.js
 * @desc   In-app notification system for CoupleGame.
 *
 * Every game event (card sent, card accepted, penalty, room join, etc.)
 * calls createNotification() here. This service:
 *   1. Persists the notification to the DB (so user can see it later)
 *   2. Pushes it to the user's socket in real-time (if they are online)
 *
 * Notification Types:
 *   CARD_RECEIVED        — Partner sent you a card
 *   CARD_ACCEPTED        — Partner accepted your card
 *   CARD_COMPLETED       — Partner marked your card as completed (awaiting your confirmation)
 *   CARD_CONFIRMED       — You confirmed the card is done ✅
 *   CARD_REJECTED        — Partner rejected your card (Penalty 3)
 *   CARD_DEFLECTED       — Partner deflected your card
 *   CARD_REMINDER        — Partner is nudging you to confirm a completed card
 *   PARTNER_JOINED       — Your partner joined the room → game is now ACTIVE
 *   FREE_CARDS_GRANTED   — Free cards were added to your deck
 *   PENALTY_RECEIVED     — You received a penalty
 *   SEND_BAN_RECEIVED    — You've been banned from sending for 24h
 */

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { GoogleAuth } = require('google-auth-library');
const { supabase } = require('../db/supabase');
const {
  NOTIFICATION_CATALOG,
  NOTIFICATION_CLASSES,
  NOTIFICATION_TIERS,
  DEFAULT_NOTIFICATION_RULES,
} = require('../constants/notificationCatalog');
const {
  getNotificationRules,
  getTemplatesMap,
} = require('./notificationRulesService');

// ─────────────────────────────────────────────────────────────
// HELPER: Load Firebase Service Account for Direct FCM HTTP v1
// ─────────────────────────────────────────────────────────────
let cachedFcmAuth = null;
let cachedFcmProjectId = null;
let warnedMissingFcmConfig = false;

const getFcmClientConfig = () => {
  if (cachedFcmAuth && cachedFcmProjectId) {
    return { auth: cachedFcmAuth, projectId: cachedFcmProjectId };
  }

  let credentials = null;
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    try {
      credentials = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    } catch (e) {
      console.warn('[NotificationService] Invalid FIREBASE_SERVICE_ACCOUNT_JSON env:', e.message);
    }
  }

  if (!credentials) {
    const candidatePaths = [
      process.env.FIREBASE_SERVICE_ACCOUNT_PATH,
      path.resolve(__dirname, '../../firebase-service-account.json'),
      path.resolve(process.cwd(), 'firebase-service-account.json'),
    ].filter(Boolean);

    for (const filePath of candidatePaths) {
      if (fs.existsSync(filePath)) {
        try {
          credentials = JSON.parse(fs.readFileSync(filePath, 'utf8'));
          break;
        } catch (e) {
          console.warn(`[NotificationService] Failed reading ${filePath}:`, e.message);
        }
      }
    }
  }

  if (!credentials || !credentials.project_id || !credentials.client_email || !credentials.private_key) {
    if (!warnedMissingFcmConfig) {
      warnedMissingFcmConfig = true;
      console.error(
        '[NotificationService] Direct FCM v1 NOT configured on this server: no valid Firebase service account found ' +
        '(checked FIREBASE_SERVICE_ACCOUNT_JSON env, FIREBASE_SERVICE_ACCOUNT_PATH env, backend-root firebase-service-account.json). ' +
        'Android push via Expo fallback will fail with InvalidCredentials for legacy ExponentPushToken[s]. ' +
        'Fix: copy the EXISTING firebase-service-account.json to the backend root on this server (no new key needed) and restart.'
      );
    }
    return null;
  }

  cachedFcmProjectId = credentials.project_id;
  cachedFcmAuth = new GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/firebase.messaging'],
  });
  console.log(`[NotificationService] Direct FCM v1 configured for project ${cachedFcmProjectId}`);

  return { auth: cachedFcmAuth, projectId: cachedFcmProjectId };
};

// ─────────────────────────────────────────────────────────────
// HELPER: Get the Socket.io emitter safely (won't crash if socket not ready)
// ─────────────────────────────────────────────────────────────
const getIoSafe = () => {
  try {
    const { getIo } = require('./socketService');
    return getIo();
  } catch {
    return null;
  }
};

const stringifyFcmData = (data = {}) => {
  const out = {};
  if (!data || typeof data !== 'object') return out;
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined || v === null) continue;
    out[String(k)] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  return out;
};

// ─────────────────────────────────────────────────────────────
// HELPER: Send Direct Push Notification via Firebase Cloud Messaging HTTP v1
// Works natively without depending on Expo's push relay credentials.
// ─────────────────────────────────────────────────────────────
const sendFcmPushNotification = async (fcmToken, title, body, data = {}) => {
  if (!fcmToken || typeof fcmToken !== 'string') {
    return { ok: false, skipped: true, reason: 'missing_fcm_token' };
  }
  const token = fcmToken.trim();
  if (token.startsWith('ExponentPushToken[') || token.startsWith('ExpoPushToken[')) {
    return { ok: false, skipped: true, reason: 'not_native_fcm_token' };
  }

  const config = getFcmClientConfig();
  if (!config) {
    return { ok: false, skipped: true, reason: 'missing_firebase_service_account' };
  }

  try {
    const client = await config.auth.getClient();
    const { token: accessToken } = await client.getAccessToken();
    if (!accessToken) {
      return { ok: false, error: 'Failed to obtain Google OAuth access token for FCM' };
    }

    const payload = {
      message: {
        token,
        notification: {
          title: title || 'SoulShuffle Alert',
          body: body || '',
        },
        data: stringifyFcmData(data),
        android: {
          priority: 'HIGH',
          notification: {
            channel_id: 'default',
            sound: 'default',
            color: '#e11d48',
            default_vibrate_timings: true,
            notification_priority: 'PRIORITY_MAX',
            visibility: 'PUBLIC',
            ...(data?.notification_id ? { tag: String(data.notification_id) } : {}),
          },
        },
        apns: {
          headers: { 'apns-priority': '10' },
          payload: {
            aps: {
              sound: 'default',
              badge: 1,
            },
          },
        },
      },
    };

    const url = `https://fcm.googleapis.com/v1/projects/${config.projectId}/messages:send`;
    const response = await axios.post(url, payload, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      timeout: 8000,
    });

    console.log(`[NotificationService] Direct FCM v1 push delivered to ${token.substring(0, 20)}...`, response.data);
    return { ok: true, provider: 'fcm_v1', projectId: config.projectId, messageName: response.data?.name };
  } catch (err) {
    const errData = err?.response?.data || err.message;
    const fcmErrorCode =
      err?.response?.data?.error?.details?.find?.((d) => d.errorCode)?.errorCode ||
      err?.response?.data?.error?.status;
    console.error(`[NotificationService] Direct FCM v1 error (${config.projectId}):`, JSON.stringify(errData));
    return {
      ok: false,
      provider: 'fcm_v1',
      projectId: config.projectId,
      errorCode: fcmErrorCode || null,
      unregistered: fcmErrorCode === 'UNREGISTERED',
      error: err?.response?.data?.error?.message || err.message,
    };
  }
};

// ─────────────────────────────────────────────────────────────
// HELPER: Send Remote Push Notification via Expo Push Service
// Delivers banner notification to device when app is CLOSED / IN BACKGROUND
// ─────────────────────────────────────────────────────────────
const sendExpoPushNotification = async (pushToken, title, body, data = {}) => {
  if (!pushToken || typeof pushToken !== 'string') {
    return { ok: false, skipped: true, reason: 'missing_expo_token' };
  }
  const token = pushToken.trim();
  if (!token.startsWith('ExponentPushToken[') && !token.startsWith('ExpoPushToken[')) {
    console.warn(`[NotificationService] Invalid push token format: ${token}`);
    return { ok: false, skipped: true, reason: 'invalid_expo_token_format' };
  }

  try {
    const payload = {
      to: token,
      sound: 'default',
      title: title || 'SoulShuffle Alert',
      body: body || '',
      data: data || {},
      priority: 'high',
      channelId: 'default',
      _displayInForeground: true,
      badge: 1,
    };

    const expoHeaders = {
      'Accept': 'application/json',
      'Accept-Encoding': 'gzip, deflate',
      'Content-Type': 'application/json',
    };
    // Expo can only resolve the project's FCM credentials for an authenticated
    // project owner. Without this header it cannot retrieve the FCM server key
    // for the recipient's app (InvalidCredentials). Uses the EXISTING Expo
    // access token from env when set — no new credential is created here.
    if (process.env.EXPO_ACCESS_TOKEN) {
      expoHeaders.Authorization = `Bearer ${process.env.EXPO_ACCESS_TOKEN}`;
    }

    const response = await axios.post('https://exp.host/--/api/v2/push/send', payload, {
      headers: expoHeaders,
      timeout: 8000,
    });

    const ticket = response.data?.data;
    if (ticket?.status === 'error') {
      const ticketErrCode = ticket?.details?.error || 'ExpoPushError';
      console.error(
        `[NotificationService] Expo push rejected for ${token.substring(0, 25)}... [${ticketErrCode}]:`,
        ticket.message
      );
      if (ticketErrCode === 'InvalidCredentials') {
        console.error(
          '[NotificationService] Hint: Expo could not retrieve the FCM server key for this token. ' +
          'Android push should go via Direct FCM v1 (existing firebase-service-account.json on the server); ' +
          'Expo fallback needs EXPO_ACCESS_TOKEN env + FCM credentials uploaded under the same EAS project as the token.'
        );
      }
      return {
        ok: false,
        provider: 'expo',
        errorCode: ticketErrCode,
        unregistered: ticketErrCode === 'DeviceNotRegistered',
        error: ticket.message,
        ticket,
      };
    }

    console.log(`[NotificationService] Expo push accepted for ${token.substring(0, 25)}...`, response.data);
    return { ok: true, provider: 'expo', ticket };
  } catch (pushErr) {
    const errMsg = pushErr?.response?.data || pushErr.message;
    console.warn('[NotificationService] Expo push HTTP error:', errMsg);
    return { ok: false, provider: 'expo', error: errMsg };
  }
};

// ─────────────────────────────────────────────────────────────
// HELPER: Deliver Remote Push (Direct FCM v1 first, Expo fallback)
// ─────────────────────────────────────────────────────────────
const deliverRemotePush = async (userId, title, body, data = {}) => {
  const result = {
    delivered: false,
    has_fcm_token: false,
    has_expo_token: false,
    fcm: null,
    expo: null,
  };

  try {
    const { data: profile } = await supabase
      .from('profiles')
      .select('preferences')
      .eq('id', userId)
      .single();

    if (!profile?.preferences) return result;

    let prefs = profile.preferences;
    if (typeof prefs === 'string') {
      try { prefs = JSON.parse(prefs); } catch {}
    }

    const pushToken = prefs?.push_token || null;
    const fcmToken = prefs?.fcm_token || null;
    result.has_expo_token = !!pushToken;
    result.has_fcm_token = !!fcmToken;

    let staleChanged = false;
    const updatedPrefs = { ...prefs };

    const pushPlatform = String(prefs?.push_platform || '').toLowerCase();
    const isAndroid = pushPlatform === 'android';

    // 1. Try Direct FCM HTTP v1 first if native FCM token exists
    let fcmRes = null;
    if (fcmToken) {
      fcmRes = await sendFcmPushNotification(fcmToken, title, body, data);
      result.fcm = fcmRes;
      if (fcmRes.ok) {
        result.delivered = true;
        return result;
      }
      if (fcmRes.unregistered) {
        delete updatedPrefs.fcm_token;
        staleChanged = true;
      }
    }

    // 2. Fallback to Expo Push Service if Expo token exists.
    // Android exception: when a native FCM token exists but the server has no
    // service account, the Expo fallback cannot succeed for legacy
    // ExponentPushToken[s] (InvalidCredentials: FCM server key not retrievable)
    // unless an EXPO_ACCESS_TOKEN is configured. Skip it instead of spamming a
    // guaranteed failure — the missing-config error above states the fix.
    if (pushToken) {
      const skipExpoForAndroid =
        isAndroid &&
        !!fcmToken &&
        fcmRes?.skipped &&
        fcmRes.reason === 'missing_firebase_service_account' &&
        !process.env.EXPO_ACCESS_TOKEN;

      if (skipExpoForAndroid) {
        result.expo = {
          ok: false,
          skipped: true,
          reason: 'expo_fallback_skipped_android_fcm_config_missing',
        };
        console.error(
          '[NotificationService] Skipping Expo fallback for Android: native FCM token present but service account missing on this server (and no EXPO_ACCESS_TOKEN env). Deploy the existing firebase-service-account.json to the backend root and restart.'
        );
      } else {
        const expoRes = await sendExpoPushNotification(pushToken, title, body, data);
        result.expo = expoRes;
        if (expoRes.ok) {
          result.delivered = true;
        } else if (expoRes.unregistered) {
          delete updatedPrefs.push_token;
          staleChanged = true;
        }
      }
    }

    if (staleChanged) {
      await supabase
        .from('profiles')
        .update({ preferences: updatedPrefs })
        .eq('id', userId);
    }

    return result;
  } catch (err) {
    console.warn('[NotificationService] deliverRemotePush error:', err.message);
    result.error = err.message;
    return result;
  }
};

// ─────────────────────────────────────────────────────────────
// v3.0 Engine Helpers: Timezone, Quiet Hours, Rotation, Caps, Bundling
// ─────────────────────────────────────────────────────────────
const recentNotifCache = new Map();
const DEDUP_WINDOW_MS = 30000; // 30s event dedup (independent of rotated body text)
const recentPhraseIndexCache = new Map(); // `${userId}:${type}` -> lastIndex
const userBundleBuffers = new Map();      // userId -> { timer, events: [] }
const lastUserNonCriticalSentAt = new Map(); // userId -> timestamp (ms)
const quietQueuedUsers = new Set();       // fast check before scanning DB

const getNotifDedupSignature = (type, data = {}, title = '') => {
  const entity =
    data?.send_id ||
    data?.entity_id ||
    data?.milestone ||
    data?.date ||
    (data?.inactivity_day != null ? `inact_${data.inactivity_day}` : '') ||
    (data?.streak != null ? `streak_${data.streak}` : '') ||
    data?.room_id ||
    title ||
    '';
  const step = data?.step_pct != null ? `:${data.step_pct}` : '';
  return `${type}:${entity}${step}`;
};

const getLocalTimeParts = (timeZone = 'Asia/Kolkata', date = new Date()) => {
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
    const hour = Number(parts.hour === '24' ? 0 : parts.hour);
    const minute = Number(parts.minute);
    return {
      dateStr: `${parts.year}-${parts.month}-${parts.day}`,
      hour: Number.isFinite(hour) ? hour : 12,
      minute: Number.isFinite(minute) ? minute : 0,
    };
  } catch {
    return getLocalTimeParts('Asia/Kolkata', date);
  }
};

const isInQuietHours = (rules, timeZone, date = new Date()) => {
  if (!rules?.quiet_hours_enabled) return false;
  const start = Number(rules.quiet_hours_start_hour ?? 23);
  const end = Number(rules.quiet_hours_end_hour ?? 8);
  if (start === end) return false;
  const { hour } = getLocalTimeParts(timeZone || rules.default_timezone, date);
  return start > end ? (hour >= start || hour < end) : (hour >= start && hour < end);
};

const formatCountdownTimeLeft = (msRemaining) => {
  const safeMs = Math.max(60 * 1000, Number(msRemaining) || 0);
  const totalMinutes = Math.round(safeMs / 60000);
  if (totalMinutes < 60) {
    return `${Math.max(1, totalMinutes)}m`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const remMins = totalMinutes % 60;
  if (totalHours < 24) {
    return remMins > 0 ? `${totalHours}h ${remMins}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
};

const pickRotatingPhrase = (userId, type, phrases = [], fallback = '') => {
  if (!Array.isArray(phrases) || phrases.length === 0) return { text: fallback, index: -1 };
  if (phrases.length === 1) return { text: phrases[0], index: 0 };

  const key = `${userId}:${type}`;
  const lastIdx = recentPhraseIndexCache.has(key) ? recentPhraseIndexCache.get(key) : -1;
  let nextIdx = Math.floor(Math.random() * phrases.length);
  if (nextIdx === lastIdx) {
    nextIdx = (lastIdx + 1 + Math.floor(Math.random() * (phrases.length - 1))) % phrases.length;
  }
  recentPhraseIndexCache.set(key, nextIdx);
  if (recentPhraseIndexCache.size > 5000) {
    const firstKey = recentPhraseIndexCache.keys().next().value;
    if (firstKey) recentPhraseIndexCache.delete(firstKey);
  }
  return { text: phrases[nextIdx], index: nextIdx };
};

const deliverNotificationImmediate = async (userId, type, title, body, data = {}, options = {}) => {
  try {
    const dedupSig = options?.exactBody
      ? `${type}:${title}:${body}`
      : getNotifDedupSignature(type, data, title);
    const dedupKey = `${userId}:${dedupSig}`;
    const lastSentAt = recentNotifCache.get(dedupKey);
    if (!options?.skipDedup && lastSentAt && Date.now() - lastSentAt < DEDUP_WINDOW_MS) {
      return null;
    }
    recentNotifCache.set(dedupKey, Date.now());
    if (recentNotifCache.size > 500) {
      const cutoff = Date.now() - DEDUP_WINDOW_MS;
      for (const [k, ts] of recentNotifCache.entries()) {
        if (ts < cutoff) recentNotifCache.delete(k);
      }
    }

    const catalogDef = NOTIFICATION_CATALOG[type] || {};
    const enrichedData = {
      ...data,
      route: data?.route || catalogDef.route || 'Main',
      tier: catalogDef.tier || 'solo',
      notif_class: catalogDef.class || 'active_play',
    };

    // 1. Persist to database
    const { data: notif, error } = await supabase
      .from('notifications')
      .insert([{ user_id: userId, type, title, body, data: enrichedData }])
      .select('id, type, title, body, data, is_read, created_at')
      .single();

    if (error) {
      console.error('[NotificationService] DB insert error:', error.message);
      return null;
    }

    lastUserNonCriticalSentAt.set(userId, Date.now());

    // 2. Push via Socket.io (real-time foreground)
    const io = getIoSafe();
    if (io) {
      io.to(`user:${userId}`).emit('new_notification', notif);

      const { count } = await supabase
        .from('notifications')
        .select('*', { count: 'exact', head: true })
        .eq('user_id', userId)
        .eq('is_read', false);

      io.to(`user:${userId}`).emit('notification_count', { unread_count: count || 0 });
    }

    // 3. Send Remote Push Notification (Direct FCM v1 + Expo fallback)
    const pushPayloadData = { ...enrichedData, type, notification_id: notif.id };
    if (options?.awaitPush) {
      const pushDiagnostics = await deliverRemotePush(userId, title, body, pushPayloadData);
      return { ...notif, pushDiagnostics };
    }

    setImmediate(() => {
      deliverRemotePush(userId, title, body, pushPayloadData).catch(() => {});
    });

    return notif;
  } catch (err) {
    console.error('[NotificationService] Unexpected error:', err.message);
    return null;
  }
};

const flushUserBundle = async (userId) => {
  const entry = userBundleBuffers.get(userId);
  if (!entry) return null;
  if (entry.timer) clearTimeout(entry.timer);
  userBundleBuffers.delete(userId);

  const events = entry.events || [];
  if (events.length === 0) return null;

  if (events.length === 1) {
    const ev = events[0];
    return deliverNotificationImmediate(userId, ev.type, ev.title, ev.body, ev.data, ev.options);
  }

  if (events.length === 2) {
    const [e1, e2] = events;
    const act1 = NOTIFICATION_CATALOG[e1.type]?.mergeAction || 'updated a card';
    const act2 = NOTIFICATION_CATALOG[e2.type]?.mergeAction || 'made a move';
    const mergedBody = act1 === act2
      ? `Your partner made 2 moves (${act1}) 💕`
      : `Your partner ${act1} and ${act2} 💕`;
    return deliverNotificationImmediate(
      userId,
      e2.type,
      '💕 Partner Activity',
      mergedBody,
      { ...(e2.data || {}), bundled_count: 2, bundled_types: [e1.type, e2.type] },
      { skipDedup: true }
    );
  }

  const latest = events[events.length - 1];
  const mergedBody = `Your partner made ${events.length} moves on your cards — open to see 👀`;
  return deliverNotificationImmediate(
    userId,
    latest.type,
    `👀 ${events.length} New Updates`,
    mergedBody,
    {
      ...(latest.data || {}),
      bundled_count: events.length,
      bundled_types: events.map((e) => e.type),
    },
    { skipDedup: true }
  );
};

const queueForQuietHours = async (userId, type, title, body, data = {}) => {
  try {
    const { data: profile } = await supabase
      .from('profiles')
      .select('preferences')
      .eq('id', userId)
      .maybeSingle();

    let prefs = profile?.preferences || {};
    if (typeof prefs === 'string') {
      try { prefs = JSON.parse(prefs); } catch { prefs = {}; }
    }

    const queue = Array.isArray(prefs.notif_quiet_queue) ? prefs.notif_quiet_queue.slice(-19) : [];
    const newSig = getNotifDedupSignature(type, data, title);
    const alreadyQueued = queue.some(
      (item) => getNotifDedupSignature(item.type, item.data || {}, item.title || '') === newSig
    );
    if (alreadyQueued) {
      return null;
    }

    queue.push({ type, title, body, data, queued_at: new Date().toISOString() });

    await supabase
      .from('profiles')
      .update({ preferences: { ...prefs, notif_quiet_queue: queue } })
      .eq('id', userId);

    quietQueuedUsers.add(userId);
    return { queued: true, reason: 'quiet_hours', count: queue.length };
  } catch (err) {
    console.warn('[NotificationService] queueForQuietHours error:', err.message);
    return null;
  }
};

const flushQuietHourQueues = async () => {
  try {
    const rules = await getNotificationRules();
    const { data: profiles } = await supabase
      .from('profiles')
      .select('id, preferences')
      .not('preferences->notif_quiet_queue', 'is', null);

    if (!profiles?.length) return 0;

    let flushedCount = 0;
    for (const p of profiles) {
      const prefs = typeof p.preferences === 'string'
        ? (() => { try { return JSON.parse(p.preferences); } catch { return {}; } })()
        : (p.preferences || {});

      const queue = Array.isArray(prefs.notif_quiet_queue) ? prefs.notif_quiet_queue : [];
      if (queue.length === 0) continue;

      const tz = prefs.timezone || rules.default_timezone || 'Asia/Kolkata';
      if (isInQuietHours(rules, tz)) continue;

      // Clear queue first to avoid double-delivery on overlap
      const updatedPrefs = { ...prefs };
      delete updatedPrefs.notif_quiet_queue;
      await supabase.from('profiles').update({ preferences: updatedPrefs }).eq('id', p.id);
      quietQueuedUsers.delete(p.id);

      // Deduplicate queued items by event signature (keep earliest/one per event)
      const dedupedQueue = [];
      const seenSigs = new Set();
      for (const item of queue) {
        const sig = getNotifDedupSignature(item.type, item.data || {}, item.title || '');
        if (seenSigs.has(sig)) continue;
        seenSigs.add(sig);
        dedupedQueue.push(item);
      }

      // Respect daily unsolicited cap on 8 AM flush
      const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const { dateStr: todayLocal } = getLocalTimeParts(tz);
      const { data: recentRows } = await supabase
        .from('notifications')
        .select('type, created_at')
        .eq('user_id', p.id)
        .gte('created_at', since24h);

      let unsolicitedToday = 0;
      (recentRows || []).forEach((r) => {
        if (getLocalTimeParts(tz, new Date(r.created_at)).dateStr !== todayLocal) return;
        if (NOTIFICATION_CATALOG[r.type]?.class === NOTIFICATION_CLASSES.UNSOLICITED) {
          unsolicitedToday += 1;
        }
      });
      const cap = Number(rules.unsolicited_daily_cap ?? 3);

      for (const item of dedupedQueue) {
        const isUnsolicited = NOTIFICATION_CATALOG[item.type]?.class === NOTIFICATION_CLASSES.UNSOLICITED;
        if (isUnsolicited && unsolicitedToday >= cap) {
          continue;
        }
        const delivered = await deliverNotificationImmediate(
          p.id,
          item.type,
          item.title,
          item.body,
          item.data || {}
        );
        if (delivered) {
          flushedCount += 1;
          if (isUnsolicited) unsolicitedToday += 1;
        }
      }
    }
    return flushedCount;
  } catch (err) {
    console.warn('[NotificationService] flushQuietHourQueues error:', err.message);
    return 0;
  }
};

const createNotification = async (userId, type, title, body, data = {}, options = {}) => {
  try {
    if (!userId) return null;

    const rules = await getNotificationRules();
    const templatesMap = await getTemplatesMap();
    const tpl = templatesMap.get(type);
    const catalogDef = NOTIFICATION_CATALOG[type] || {};
    const notifClass = options?.notifClass || catalogDef.class || NOTIFICATION_CLASSES.ACTIVE_PLAY;
    const tier = options?.tier || catalogDef.tier || NOTIFICATION_TIERS.SOLO;
    const isAdminOrForced = Boolean(
      options?.force ||
      options?.awaitPush ||
      notifClass === NOTIFICATION_CLASSES.ADMIN ||
      type === 'ADMIN_BROADCAST' ||
      type === 'MANUAL_BROADCAST' ||
      type === 'MANUAL_SINGLE' ||
      type === 'TEST_NOTIFICATION'
    );

    // 1. Respect Admin Template Enable/Disable toggle (never blocks forced admin alerts)
    if (!isAdminOrForced && tpl && tpl.is_enabled === false) {
      return null;
    }

    // 2. Resolve Title & Rotating Copy (unless caller passed an explicit dynamic body or countdown)
    let resolvedTitle = title || tpl?.title || catalogDef.title || 'SoulShuffle';
    let resolvedBody = body || tpl?.body || '';

    const shouldRotate = !options?.exactBody && Array.isArray(catalogDef.phrases) && catalogDef.phrases.length > 1;
    if (shouldRotate) {
      // Check if admin manually customized the template body away from default phrase[0]
      const adminCustomizedBody = tpl?.body && tpl.body !== catalogDef.phrases[0] && tpl.body !== 'Custom notification message';
      if (adminCustomizedBody && options?.preferAdminTemplate) {
        resolvedBody = tpl.body;
      } else {
        const picked = pickRotatingPhrase(userId, type, catalogDef.phrases, resolvedBody);
        resolvedBody = picked.text;
      }
    } else if (!resolvedBody && catalogDef.phrases?.length) {
      resolvedBody = catalogDef.phrases[0];
    }

    // Bypass caps/quiet/bundling for Admin, Time-Critical, and forced sends.
    // Action notifications (partner just sent/accepted/completed a card, etc.)
    // must reach the phone instantly too — bundling (75s) or the 11PM-8AM
    // quiet queue made them feel like they never arrived ("not working"),
    // while daily anchors (solo) arrived normally. Bypass quiet+bundle for
    // ACTIVE_PLAY so mergeable card actions deliver immediately, untouched.
    if (isAdminOrForced || notifClass === NOTIFICATION_CLASSES.TIME_CRITICAL) {
      return deliverNotificationImmediate(userId, type, resolvedTitle, resolvedBody, data, options);
    }
    if (notifClass === NOTIFICATION_CLASSES.ACTIVE_PLAY && !options?.exactBody) {
      return deliverNotificationImmediate(userId, type, resolvedTitle, resolvedBody, data, { ...options, skipDedup: true });
    }

    // Fetch user timezone, preferences & quiet queue
    let userTz = rules.default_timezone || 'Asia/Kolkata';
    let userPrefs = {};
    try {
      const { data: prof } = await supabase
        .from('profiles')
        .select('preferences')
        .eq('id', userId)
        .maybeSingle();
      userPrefs = typeof prof?.preferences === 'string'
        ? (() => { try { return JSON.parse(prof.preferences); } catch { return {}; } })()
        : (prof?.preferences || {});
      if (userPrefs?.timezone) userTz = userPrefs.timezone;
      if (userPrefs?.notifications === false && !options?.bypassUserPref) {
        return null;
      }
    } catch {}

    const quietQueue = Array.isArray(userPrefs?.notif_quiet_queue) ? userPrefs.notif_quiet_queue : [];
    const { dateStr: todayLocal } = getLocalTimeParts(userTz);

    // 3. Class-Based Volume Caps & Cooldown (checked BEFORE Quiet Hours so overnight queue cannot bypass caps!)
    if (notifClass === NOTIFICATION_CLASSES.UNSOLICITED) {
      // 30-min cooldown between unsolicited pings to same user (including queued overnight pings)
      const cooldownMs = (rules.user_cooldown_minutes ?? 30) * 60 * 1000;
      const lastSent = lastUserNonCriticalSentAt.get(userId) || 0;
      const lastQueuedMs = quietQueue.reduce((maxTs, q) => {
        if (NOTIFICATION_CATALOG[q.type]?.class !== NOTIFICATION_CLASSES.UNSOLICITED) return maxTs;
        const ts = q.queued_at ? new Date(q.queued_at).getTime() : 0;
        return ts > maxTs ? ts : maxTs;
      }, 0);
      const latestPingMs = Math.max(lastSent, lastQueuedMs);
      if (cooldownMs > 0 && latestPingMs > 0 && Date.now() - latestPingMs < cooldownMs && !catalogDef.isAnchor) {
        return null;
      }

      // Count today's unsolicited notifications (DB + already queued for today)
      const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const { data: recentRows } = await supabase
        .from('notifications')
        .select('type, created_at, data')
        .eq('user_id', userId)
        .gte('created_at', since24h);

      let unsolicitedToday = 0;
      let anchorsFiredToday = 0;
      (recentRows || []).forEach((r) => {
        const { dateStr } = getLocalTimeParts(userTz, new Date(r.created_at));
        if (dateStr !== todayLocal) return;
        const rDef = NOTIFICATION_CATALOG[r.type];
        if (rDef?.class === NOTIFICATION_CLASSES.UNSOLICITED) {
          unsolicitedToday += 1;
          if (rDef.isAnchor) anchorsFiredToday += 1;
        }
      });

      quietQueue.forEach((q) => {
        const qDef = NOTIFICATION_CATALOG[q.type];
        if (qDef?.class === NOTIFICATION_CLASSES.UNSOLICITED) {
          unsolicitedToday += 1;
          if (qDef.isAnchor) anchorsFiredToday += 1;
        }
      });

      const plannedAnchors = (rules.daily_love_fact_enabled ? 1 : 0) + (rules.evening_play_nudge_enabled ? 1 : 0);
      const remainingAnchors = Math.max(0, plannedAnchors - anchorsFiredToday);
      const cap = Number(rules.unsolicited_daily_cap ?? 3);

      // Reserve slots for unspent anchors so Love Fact & Evening Nudge always fit in cap
      const effectiveUsed = catalogDef.isAnchor ? unsolicitedToday : unsolicitedToday + remainingAnchors;
      if (effectiveUsed >= cap) {
        return null;
      }
    }

    if (notifClass === NOTIFICATION_CLASSES.MILESTONE && catalogDef.specialEmotional) {
      const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const { data: recentMilestones } = await supabase
        .from('notifications')
        .select('type, created_at')
        .eq('user_id', userId)
        .in('type', ['TOP_COUPLES_TIER', 'MONTHLY_JOURNEY'])
        .gte('created_at', since24h);

      const specialToday = (recentMilestones || []).filter(
        (r) => getLocalTimeParts(userTz, new Date(r.created_at)).dateStr === todayLocal
      ).length + quietQueue.filter((q) => ['TOP_COUPLES_TIER', 'MONTHLY_JOURNEY'].includes(q.type)).length;

      if (specialToday >= Number(rules.milestone_special_daily_cap ?? 1)) {
        return null;
      }
    }

    // 4. Quiet Hours (11 PM - 8 AM local time) -> Queue for 8:00 AM delivery (deduped)
    if (!options?.skipQuietHours && isInQuietHours(rules, userTz)) {
      return queueForQuietHours(userId, type, resolvedTitle, resolvedBody, data);
    }

    // 5. Bundling Engine (Solo fires immediately; Mergeable buffers 60-90s)
    if (tier === NOTIFICATION_TIERS.MERGEABLE && !options?.immediate && Number(rules.bundling_window_seconds) > 0) {
      let buf = userBundleBuffers.get(userId);
      if (!buf) {
        const windowMs = Number(rules.bundling_window_seconds || 75) * 1000;
        const timer = setTimeout(() => {
          flushUserBundle(userId).catch(() => {});
        }, windowMs);
        if (typeof timer.unref === 'function') timer.unref();
        buf = { timer, events: [] };
        userBundleBuffers.set(userId, buf);
      }
      buf.events.push({ type, title: resolvedTitle, body: resolvedBody, data, options });
      return { bundled: true, queued_count: buf.events.length, type };
    }

    return deliverNotificationImmediate(userId, type, resolvedTitle, resolvedBody, data, options);
  } catch (err) {
    console.error('[NotificationService] createNotification error:', err.message);
    return null;
  }
};

// ─────────────────────────────────────────────────────────────
// Save / Register Push Token(s) for a User
// Supports both string token and { pushToken, fcmToken, platform }
// ─────────────────────────────────────────────────────────────
const savePushToken = async (userId, tokenInput) => {
  const payload =
    typeof tokenInput === 'string'
      ? { pushToken: tokenInput }
      : (tokenInput || {});

  const cleanExpo = typeof payload.pushToken === 'string' ? payload.pushToken.trim() : null;
  const cleanFcm = typeof payload.fcmToken === 'string' ? payload.fcmToken.trim() : null;
  const cleanPlatform = typeof payload.platform === 'string' ? payload.platform.trim() : null;
  const cleanTimezone = typeof payload.timezone === 'string' ? payload.timezone.trim() : null;

  if (!cleanExpo && !cleanFcm && !cleanTimezone) return null;

  try {
    const { data: profile } = await supabase
      .from('profiles')
      .select('preferences')
      .eq('id', userId)
      .single();

    let currentPrefs = profile?.preferences || { theme: 'dark', notifications: true };
    if (typeof currentPrefs === 'string') {
      try { currentPrefs = JSON.parse(currentPrefs); } catch {}
    }

    const updatedPrefs = {
      ...currentPrefs,
      ...(cleanExpo ? { push_token: cleanExpo } : {}),
      ...(cleanFcm ? { fcm_token: cleanFcm } : {}),
      ...(cleanPlatform ? { push_platform: cleanPlatform } : {}),
      ...(cleanTimezone ? { timezone: cleanTimezone } : {}),
      push_updated_at: new Date().toISOString(),
    };

    const { data, error } = await supabase
      .from('profiles')
      .update({ preferences: updatedPrefs })
      .eq('id', userId)
      .select()
      .single();

    if (error) {
      console.error('[NotificationService] Failed to save push token:', error.message);
      throw error;
    }

    console.log(
      `[NotificationService] Saved push tokens for user ${userId}: expo=${cleanExpo ? cleanExpo.substring(0, 25) + '...' : 'none'}, fcm=${cleanFcm ? cleanFcm.substring(0, 18) + '...' : 'none'}`
    );
    return data;
  } catch (err) {
    console.error('[NotificationService] savePushToken error:', err.message);
    throw err;
  }
};

// ─────────────────────────────────────────────────────────────
// Get Notifications for a User (paginated)
// ─────────────────────────────────────────────────────────────
const getNotifications = async (userId, { page = 1, limit = 20 } = {}) => {
  const from = (page - 1) * limit;
  const to   = from + limit - 1;

  const { data, error, count } = await supabase
    .from('notifications')
    .select('id, type, title, body, data, is_read, created_at', { count: 'exact' })
    .eq('user_id', userId)
    .order('is_read', { ascending: true })
    .order('created_at', { ascending: false })
    .range(from, to);

  if (error) throw error;

  return {
    notifications: data || [],
    total: count || 0,
    page,
    limit,
    has_more: (count || 0) > to + 1,
  };
};

// ─────────────────────────────────────────────────────────────
// Get Unread Count
// ─────────────────────────────────────────────────────────────
const getUnreadCount = async (userId) => {
  const { count, error } = await supabase
    .from('notifications')
    .select('*', { count: 'exact', head: true })
    .eq('user_id', userId)
    .eq('is_read', false);

  if (error) throw error;
  return count || 0;
};

// ─────────────────────────────────────────────────────────────
// Mark One Notification as Read
// ─────────────────────────────────────────────────────────────
const markAsRead = async (userId, notifId) => {
  const { data, error } = await supabase
    .from('notifications')
    .update({ is_read: true })
    .eq('id', notifId)
    .eq('user_id', userId) // security: only own notifs
    .select()
    .single();

  if (error || !data) {
    const err = new Error('Notification not found.');
    err.status = 404;
    throw err;
  }
  return data;
};

// ─────────────────────────────────────────────────────────────
// Mark All Notifications as Read
// ─────────────────────────────────────────────────────────────
const markAllAsRead = async (userId) => {
  const { error } = await supabase
    .from('notifications')
    .update({ is_read: true })
    .eq('user_id', userId)
    .eq('is_read', false);

  if (error) throw error;
  return { success: true };
};

// ─────────────────────────────────────────────────────────────
// Delete a Notification
// ─────────────────────────────────────────────────────────────
const deleteNotification = async (userId, notifId) => {
  const { error } = await supabase
    .from('notifications')
    .delete()
    .eq('id', notifId)
    .eq('user_id', userId);

  if (error) throw error;
  return { success: true };
};


const removePushToken = async (userId, pushToken, fcmToken = null) => {
  try {
    const { data: profile } = await supabase
      .from('profiles')
      .select('preferences')
      .eq('id', userId)
      .single();

    let currentPrefs = profile?.preferences || {};
    if (typeof currentPrefs === 'string') {
      try { currentPrefs = JSON.parse(currentPrefs); } catch {}
    }

    let changed = false;
    if (pushToken && currentPrefs?.push_token === pushToken) {
      delete currentPrefs.push_token;
      changed = true;
    }
    if (fcmToken && currentPrefs?.fcm_token === fcmToken) {
      delete currentPrefs.fcm_token;
      changed = true;
    }

    if (changed) {
      const { error } = await supabase
        .from('profiles')
        .update({ preferences: currentPrefs })
        .eq('id', userId);
      if (error) throw new Error(error.message);
    }
    return true;
  } catch (err) {
    console.error('[NotificationService] removePushToken error:', err.message);
    return true; // Never crash logout
  }
};

module.exports = {
  removePushToken,
  createNotification,
  deliverNotificationImmediate,
  flushUserBundle,
  flushQuietHourQueues,
  getLocalTimeParts,
  isInQuietHours,
  formatCountdownTimeLeft,
  pickRotatingPhrase,
  savePushToken,
  sendExpoPushNotification,
  sendFcmPushNotification,
  deliverRemotePush,
  getNotifications,
  getUnreadCount,
  markAsRead,
  markAllAsRead,
  deleteNotification,
};
