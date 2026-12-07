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

// ─────────────────────────────────────────────────────────────
// HELPER: Load Firebase Service Account for Direct FCM HTTP v1
// ─────────────────────────────────────────────────────────────
let cachedFcmAuth = null;
let cachedFcmProjectId = null;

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
    return null;
  }

  cachedFcmProjectId = credentials.project_id;
  cachedFcmAuth = new GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/firebase.messaging'],
  });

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

    const response = await axios.post('https://exp.host/--/api/v2/push/send', payload, {
      headers: {
        'Accept': 'application/json',
        'Accept-Encoding': 'gzip, deflate',
        'Content-Type': 'application/json',
      },
      timeout: 8000,
    });

    const ticket = response.data?.data;
    if (ticket?.status === 'error') {
      const ticketErrCode = ticket?.details?.error || 'ExpoPushError';
      console.error(
        `[NotificationService] Expo push rejected for ${token.substring(0, 25)}... [${ticketErrCode}]:`,
        ticket.message
      );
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

    // 1. Try Direct FCM HTTP v1 first if native FCM token exists
    if (fcmToken) {
      const fcmRes = await sendFcmPushNotification(fcmToken, title, body, data);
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

    // 2. Fallback to Expo Push Service if Expo token exists
    if (pushToken) {
      const expoRes = await sendExpoPushNotification(pushToken, title, body, data);
      result.expo = expoRes;
      if (expoRes.ok) {
        result.delivered = true;
      } else if (expoRes.unregistered) {
        delete updatedPrefs.push_token;
        staleChanged = true;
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
// Core: Create & Push a Notification
// Call this from any service to notify a user.
//
// @param {string} userId     - The recipient user's UUID
// @param {string} type       - One of the NOTIFICATION TYPES above
// @param {string} title      - Short title (shown in bell icon popup)
// @param {string} body       - Longer description text
// @param {object} data       - Extra context: { send_id, card_id, room_id, ... }
// @param {object} options    - Optional flags: { awaitPush?: boolean }
// ─────────────────────────────────────────────────────────────
const recentNotifCache = new Map();
const DEDUP_WINDOW_MS = 2000;

const createNotification = async (userId, type, title, body, data = {}, options = {}) => {
  try {
    const dedupKey = `${userId}:${type}:${title}:${body}`;
    const lastSentAt = recentNotifCache.get(dedupKey);
    if (lastSentAt && Date.now() - lastSentAt < DEDUP_WINDOW_MS) {
      return null;
    }
    recentNotifCache.set(dedupKey, Date.now());
    if (recentNotifCache.size > 500) {
      const cutoff = Date.now() - DEDUP_WINDOW_MS;
      for (const [k, ts] of recentNotifCache.entries()) {
        if (ts < cutoff) recentNotifCache.delete(k);
      }
    }

    // 1. Persist to database
    const { data: notif, error } = await supabase
      .from('notifications')
      .insert([{ user_id: userId, type, title, body, data }])
      .select('id, type, title, body, data, is_read, created_at')
      .single();

    if (error) {
      console.error('[NotificationService] DB insert error:', error.message);
      return null;
    }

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
    const pushPayloadData = { ...data, type, notification_id: notif.id };
    if (options?.awaitPush) {
      const pushDiagnostics = await deliverRemotePush(userId, title, body, pushPayloadData);
      return { ...notif, pushDiagnostics };
    }

    setImmediate(() => {
      deliverRemotePush(userId, title, body, pushPayloadData).catch(() => {});
    });

    return notif;
  } catch (err) {
    // Notifications should NEVER crash the calling service
    console.error('[NotificationService] Unexpected error:', err.message);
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

  if (!cleanExpo && !cleanFcm) return null;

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
