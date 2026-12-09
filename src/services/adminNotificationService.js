'use strict';
/**
 * @file   adminNotificationService.js
 * @desc   Admin-side notification management.
 *
 * Features:
 *  A. getNotificationTemplates  — list all auto notification types with enable/disable
 *  B. updateTemplate            — edit title/body text of a notification type
 *  C. toggleTemplate            — enable / disable a notification type system-wide
 *  D. sendManualNotification    — admin pushes a custom notification to one or ALL users
 *  E. getScheduledNotifications — list pending scheduled notifications
 *  F. scheduleNotification      — schedule a notification for a future time
 *  G. cancelScheduledNotification — cancel a pending scheduled notification
 *  H. getAdminNotificationStats — counts for the admin dashboard
 *  I. runScheduledNotifications — called internally; sends due scheduled notifications
 */

const { supabase } = require('../db/supabase');
const { createNotification } = require('./notificationService');
const { NOTIFICATION_CATALOG, DEFAULT_NOTIFICATION_RULES } = require('../constants/notificationCatalog');
const {
  getNotificationRules,
  updateNotificationRules,
  syncCatalogTemplatesToDb,
  invalidateTemplatesCache,
} = require('./notificationRulesService');

// ─────────────────────────────────────────────────────────────
// A. Get Notification Templates (all v3.0 types + metadata + DB toggles)
// ─────────────────────────────────────────────────────────────
const getNotificationTemplates = async () => {
  await syncCatalogTemplatesToDb();
  const { data, error } = await supabase
    .from('notification_templates')
    .select('*')
    .order('type');

  if (error) throw error;
  return (data || []).map((row) => {
    const def = NOTIFICATION_CATALOG[row.type] || {};
    return {
      ...row,
      category: def.category || 'System / Legacy',
      tier: def.tier || 'solo',
      notif_class: def.class || 'active_play',
      route: def.route || 'Main',
      phrases: def.phrases || [],
      templatesByPct: def.templatesByPct || null,
      is_retired: row.type === 'CARD_DEADLINE_WARN' || row.type === 'ROOM_EXPIRING_SOON',
    };
  });
};

// ─────────────────────────────────────────────────────────────
// B. Update Template text (title / body)
// ─────────────────────────────────────────────────────────────
const updateTemplate = async (id, { title, body }) => {
  const updates = { updated_at: new Date().toISOString() };
  if (title !== undefined) updates.title = title.trim();
  if (body  !== undefined) updates.body  = body.trim();

  if (!updates.title && !updates.body) {
    const e = new Error('Provide at least title or body to update.'); e.status = 400; throw e;
  }

  const { data, error } = await supabase
    .from('notification_templates')
    .update(updates)
    .eq('id', id)
    .select()
    .single();

  if (error || !data) { const e = new Error('Template not found.'); e.status = 404; throw e; }
  invalidateTemplatesCache();
  return data;
};

// ─────────────────────────────────────────────────────────────
// C. Toggle a notification type on/off
// ─────────────────────────────────────────────────────────────
const toggleTemplate = async (id, is_enabled) => {
  const { data, error } = await supabase
    .from('notification_templates')
    .update({ is_enabled, updated_at: new Date().toISOString() })
    .eq('id', id)
    .select()
    .single();

  if (error || !data) { const e = new Error('Template not found.'); e.status = 404; throw e; }
  invalidateTemplatesCache();
  return data;
};

// ─────────────────────────────────────────────────────────────
// D. Send a Manual Notification (System Overall Alert OR Custom Broadcast/Single)
// Guarantee delivery to app + phone (bypasses quiet hours, caps & user mute pref)
// ─────────────────────────────────────────────────────────────
const sendManualNotification = async (adminId, {
  title,
  body,
  target_user_id,
  mode = 'custom', // 'custom' | 'system_overall' | 'bundle_ending_soon'
  route = 'Popup',
  data = {},
}) => {
  if (!title?.trim() || !body?.trim()) {
    const e = new Error('title and body are required.'); e.status = 400; throw e;
  }

  const isSingle = mode !== 'system_overall' && Boolean(target_user_id && target_user_id.trim());
  const eventType = mode === 'bundle_ending_soon'
    ? 'BUNDLE_ENDING_SOON'
    : (isSingle ? 'MANUAL_SINGLE' : 'MANUAL_BROADCAST');

  const payloadData = {
    ...data,
    mode,
    is_system_alert: mode === 'system_overall',
    route: route || (mode === 'bundle_ending_soon' ? 'Store' : 'Popup'),
  };
  const forceOptions = {
    force: true,
    exactBody: true,
    immediate: true,
    awaitPush: true,
    bypassUserPref: true,
    skipQuietHours: true,
    skipDedup: true,
  };

  if (isSingle) {
    const res = await createNotification(target_user_id.trim(), eventType, title.trim(), body.trim(), payloadData, forceOptions);
    const diag = res?.pushDiagnostics || {};
    await supabase.from('admin_notification_logs').insert([{
      admin_id: adminId,
      type: 'MANUAL_SINGLE',
      title: title.trim(),
      body: body.trim(),
      target_user_id: target_user_id.trim(),
      sent_count: 1,
    }]);

    return {
      sent_count: 1,
      push_delivered: diag.delivered ? 1 : 0,
      fcm_delivered: diag.fcm?.ok ? 1 : 0,
      expo_delivered: diag.expo?.ok ? 1 : 0,
      no_token_count: (!diag.has_fcm_token && !diag.has_expo_token) ? 1 : 0,
      target: 'single_user',
      mode,
    };
  }

  const { data: users, error: usersErr } = await supabase
    .from('users')
    .select('id');

  if (usersErr) throw usersErr;
  if (!users?.length) {
    return { sent_count: 0, push_delivered: 0, fcm_delivered: 0, expo_delivered: 0, no_token_count: 0, target: 'all', mode };
  }

  let sentCount = 0;
  let pushDelivered = 0;
  let fcmDelivered = 0;
  let expoDelivered = 0;
  let noTokenCount = 0;

  const batchSize = 30;
  for (let i = 0; i < users.length; i += batchSize) {
    const batch = users.slice(i, i + batchSize);
    const results = await Promise.allSettled(
      batch.map(u => createNotification(u.id, eventType, title.trim(), body.trim(), payloadData, forceOptions))
    );
    results.forEach((r) => {
      if (r.status === 'fulfilled' && r.value) {
        sentCount += 1;
        const diag = r.value.pushDiagnostics || {};
        if (diag.delivered) pushDelivered += 1;
        if (diag.fcm?.ok) fcmDelivered += 1;
        if (diag.expo?.ok) expoDelivered += 1;
        if (!diag.has_fcm_token && !diag.has_expo_token) noTokenCount += 1;
      }
    });
  }

  await supabase.from('admin_notification_logs').insert([{
    admin_id: adminId,
    type: mode === 'system_overall' ? 'SYSTEM_OVERALL' : 'MANUAL_BROADCAST',
    title: title.trim(),
    body: body.trim(),
    target_user_id: null,
    sent_count: sentCount,
  }]);

  return {
    sent_count: sentCount,
    push_delivered: pushDelivered,
    fcm_delivered: fcmDelivered,
    expo_delivered: expoDelivered,
    no_token_count: noTokenCount,
    target: 'all',
    mode,
  };
};

// ─────────────────────────────────────────────────────────────
// E. Get Scheduled Notifications
// ─────────────────────────────────────────────────────────────
const getScheduledNotifications = async () => {
  const { data, error } = await supabase
    .from('scheduled_notifications')
    .select(`
      id, title, body, data, target_type, target_user_id,
      scheduled_for, status, created_at,
      admins ( name, email )
    `)
    .order('scheduled_for', { ascending: true });

  if (error) throw error;
  return data;
};

// ─────────────────────────────────────────────────────────────
// F. Schedule a Notification for future delivery
// ─────────────────────────────────────────────────────────────
const scheduleNotification = async (adminId, { title, body, target_type, target_user_id, scheduled_for, data = {} }) => {
  if (!title?.trim() || !body?.trim()) {
    const e = new Error('title and body are required.'); e.status = 400; throw e;
  }
  if (!scheduled_for) {
    const e = new Error('scheduled_for datetime is required.'); e.status = 400; throw e;
  }
  if (new Date(scheduled_for) <= new Date()) {
    const e = new Error('scheduled_for must be in the future.'); e.status = 400; throw e;
  }
  if (target_type === 'single' && !target_user_id) {
    const e = new Error('target_user_id is required for single-user notifications.'); e.status = 400; throw e;
  }

  const { data: sched, error } = await supabase
    .from('scheduled_notifications')
    .insert([{
      admin_id: adminId,
      title: title.trim(),
      body: body.trim(),
      data,
      target_type: target_type || 'all',
      target_user_id: target_user_id || null,
      scheduled_for,
      status: 'PENDING',
    }])
    .select()
    .single();

  if (error) throw error;
  return sched;
};

// ─────────────────────────────────────────────────────────────
// G. Cancel a Scheduled Notification
// ─────────────────────────────────────────────────────────────
const cancelScheduledNotification = async (id) => {
  const { data, error } = await supabase
    .from('scheduled_notifications')
    .update({ status: 'CANCELLED' })
    .eq('id', id)
    .eq('status', 'PENDING') // can only cancel if still pending
    .select()
    .single();

  if (error || !data) { const e = new Error('Scheduled notification not found or already sent/cancelled.'); e.status = 404; throw e; }
  return data;
};

// ─────────────────────────────────────────────────────────────
// H. Admin Notification Stats
// ─────────────────────────────────────────────────────────────
const getAdminNotificationStats = async () => {
  const [
    { count: totalSent },
    { count: unreadTotal },
    { count: pendingScheduled },
    { count: broadcasts },
  ] = await Promise.all([
    supabase.from('notifications').select('*', { count: 'exact', head: true }),
    supabase.from('notifications').select('*', { count: 'exact', head: true }).eq('is_read', false),
    supabase.from('scheduled_notifications').select('*', { count: 'exact', head: true }).eq('status', 'PENDING'),
    supabase.from('admin_notification_logs').select('*', { count: 'exact', head: true }).eq('type', 'MANUAL_BROADCAST'),
  ]);

  return {
    total_sent:        totalSent        || 0,
    total_unread:      unreadTotal      || 0,
    pending_scheduled: pendingScheduled || 0,
    total_broadcasts:  broadcasts       || 0,
  };
};

// ─────────────────────────────────────────────────────────────
// I. Get Admin Notification Logs (send history)
// ─────────────────────────────────────────────────────────────
const getAdminNotificationLogs = async () => {
  const { data, error } = await supabase
    .from('admin_notification_logs')
    .select(`
      id, type, title, body, sent_count, target_user_id, created_at,
      admins ( name, email )
    `)
    .order('created_at', { ascending: false })
    .limit(50);

  if (error) throw error;
  return data;
};

// ─────────────────────────────────────────────────────────────
// INTERNAL: Run Due Scheduled Notifications
// Called on an interval from the server entry point.
// Checks for PENDING scheduled_notifications where scheduled_for <= NOW()
// and fires them.
// ─────────────────────────────────────────────────────────────
const runScheduledNotifications = async () => {
  const now = new Date().toISOString();

  const { data: due, error } = await supabase
    .from('scheduled_notifications')
    .select('*')
    .eq('status', 'PENDING')
    .lte('scheduled_for', now);

  if (error || !due?.length) return;

  for (const sched of due) {
    try {
      // Mark as SENDING immediately to prevent double-fire
      await supabase.from('scheduled_notifications')
        .update({ status: 'SENDING' })
        .eq('id', sched.id);

      let sentCount = 0;

      if (sched.target_type === 'single' && sched.target_user_id) {
        await createNotification(sched.target_user_id, 'MANUAL_SINGLE', sched.title, sched.body, sched.data || {}, { force: true, exactBody: true });
        sentCount = 1;
      } else {
        // Broadcast to all
        const { data: users } = await supabase.from('users').select('id');
        if (users?.length) {
          const batchSize = 50;
          for (let i = 0; i < users.length; i += batchSize) {
            const batch = users.slice(i, i + batchSize);
            await Promise.allSettled(
              batch.map(u => createNotification(u.id, 'MANUAL_BROADCAST', sched.title, sched.body, sched.data || {}, { force: true, exactBody: true }))
            );
            sentCount += batch.length;
          }
        }
      }

      await supabase.from('scheduled_notifications')
        .update({ status: 'SENT', sent_count: sentCount, sent_at: new Date().toISOString() })
        .eq('id', sched.id);

      console.log(`[ScheduledNotif] Sent "${sched.title}" to ${sentCount} user(s)`);
    } catch (err) {
      console.error(`[ScheduledNotif] Failed to send id=${sched.id}:`, err.message);
      await supabase.from('scheduled_notifications')
        .update({ status: 'FAILED' })
        .eq('id', sched.id);
    }
  }
};

// ─────────────────────────────────────────────────────────────
// J. Trigger Anniversary Notifications
// Finds users whose Anniversary is today and sends a notification.
// ─────────────────────────────────────────────────────────────
const triggerAnniversaryNotifications = async (adminId) => {
  // 1. Find the Anniversary Question
  const { data: question } = await supabase
    .from('questions')
    .select('id')
    .ilike('text', '%Anniversary%')
    .single();

  if (!question) return { sent_count: 0, message: 'Anniversary question not found.' };

  // 2. Fetch all answers to this question
  // In production with millions of users, this should be an RPC call or paginated.
  const { data: answers, error } = await supabase
    .from('user_answers')
    .select('user_id, text_value')
    .eq('question_id', question.id)
    .not('text_value', 'is', null);

  if (error) throw error;

  const today = new Date();
  const currentMonth = today.getMonth() + 1;
  const currentDay = today.getDate();

  let sentCount = 0;
  const toNotify = [];

  for (const ans of answers) {
    try {
      const annivDate = new Date(ans.text_value);
      if (isNaN(annivDate.getTime())) continue; // invalid date

      const annivMonth = annivDate.getMonth() + 1;
      const annivDay = annivDate.getDate();
      const years = today.getFullYear() - annivDate.getFullYear();

      // If it's their anniversary today AND it's been at least 1 year
      if (annivMonth === currentMonth && annivDay === currentDay && years > 0) {
        toNotify.push({
          userId: ans.user_id,
          years
        });
      }
    } catch (e) {
      // skip invalid dates
    }
  }

  // Send notifications
  for (const item of toNotify) {
    await createNotification(
      item.userId,
      'ADMIN_BROADCAST',
      `Happy ${item.years} Year Anniversary! 🎉`,
      `Wishing you and your partner a beautiful day full of love and joy. Keep the spark alive! ❤️`,
      { type: 'anniversary' }
    );
    sentCount++;
  }

  // Log it if manually triggered by an admin
  if (adminId) {
    await supabase.from('admin_notification_logs').insert([{
      admin_id: adminId, 
      type: 'MANUAL_BROADCAST', 
      title: 'Anniversary Notifications (Auto)', 
      body: 'Triggered Anniversary push',
      target_user_id: null, 
      sent_count: sentCount,
    }]);
  }

  return { sent_count: sentCount };
};

const getRules = async () => getNotificationRules(true);

const updateRules = async (updates) => updateNotificationRules(updates);

const resetRules = async () => updateNotificationRules(DEFAULT_NOTIFICATION_RULES);

module.exports = {
  getNotificationTemplates,
  updateTemplate,
  toggleTemplate,
  sendManualNotification,
  getScheduledNotifications,
  scheduleNotification,
  cancelScheduledNotification,
  getAdminNotificationStats,
  getAdminNotificationLogs,
  runScheduledNotifications,
  triggerAnniversaryNotifications,
  getRules,
  updateRules,
  resetRules,
};
