'use strict';
/**
 * gameSchedulerService.js — Spec v3.0 Scheduler
 * Runs:
 *  - Every 1m: Quiet-hour queue flush (8:00 AM local), Daily Love Fact (12:30 PM), Evening Play Nudge (9:00 PM)
 *  - Every 5m: Percentage Countdowns (T1 50/80/95%, T2 60/90%, T3 85% with 30m short-window spacing),
 *              Card Reminders (max 3/card, 4h gap), Expired Dares & Expired Rooms
 *  - Every 1h: Inactivity Recovery Nudge (Day 1/3/7, silent after Day 7), Partner Inactive
 *  - Every 6h: Streaks, Completion Rate, Level Up, Partner Hit Milestone, Top Couples Tier, Monthly Journey
 *  - Every 24h: Weekly Recap & Relationship Milestones
 */

const { supabase } = require('../db/supabase');
const {
  createNotification,
  flushQuietHourQueues,
  getLocalTimeParts,
  formatCountdownTimeLeft,
} = require('./notificationService');
const { getNotificationRules } = require('./notificationRulesService');
const {
  NOTIFICATION_CATALOG,
  LOVE_FACTS,
  EVENING_PLAY_GENERAL,
  EVENING_PLAY_EVENT_OVERRIDES,
  INACTIVITY_ANGLE_POOL,
} = require('../constants/notificationCatalog');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// In-memory fired cache (also verified against recent DB notifications so restarts stay idempotent)
const firedCountdownCache = new Map(); // `${type}:${entityId}` -> { steps: Set<number>, lastAt: number }
let schedulerStarted = false;

const getFiredRecord = async (type, entityId) => {
  const cacheKey = `${type}:${entityId}`;
  if (firedCountdownCache.has(cacheKey)) {
    return firedCountdownCache.get(cacheKey);
  }
  const rec = { steps: new Set(), lastAt: 0 };
  try {
    const { data: rows } = await supabase
      .from('notifications')
      .select('data, created_at')
      .eq('type', type)
      .contains('data', { entity_id: String(entityId) })
      .order('created_at', { ascending: true });

    (rows || []).forEach((r) => {
      const pct = Number(r.data?.step_pct);
      if (Number.isFinite(pct)) rec.steps.add(pct);
      const ts = new Date(r.created_at).getTime();
      if (ts > rec.lastAt) rec.lastAt = ts;
    });
  } catch {}
  firedCountdownCache.set(cacheKey, rec);
  if (firedCountdownCache.size > 4000) {
    const firstKey = firedCountdownCache.keys().next().value;
    if (firstKey) firedCountdownCache.delete(firstKey);
  }
  return rec;
};

/**
 * Evaluate percentage ladder for a single entity & fire due step if eligible.
 */
const evaluateCountdown = async ({
  userId,
  type,
  entityId,
  startTimeMs,
  endTimeMs,
  steps,
  minSpacingMs,
  extraData = {},
}) => {
  if (!userId || !entityId || !startTimeMs || !endTimeMs || endTimeMs <= startTimeMs) return false;
  const nowMs = Date.now();
  if (nowMs >= endTimeMs || nowMs < startTimeMs) return false;

  const totalMs = endTimeMs - startTimeMs;
  const elapsedPct = ((nowMs - startTimeMs) / totalMs) * 100;
  const sortedSteps = [...steps].sort((a, b) => a - b);
  const finalStep = sortedSteps[sortedSteps.length - 1];
  const dueSteps = sortedSteps.filter((s) => elapsedPct >= s);
  if (dueSteps.length === 0) return false;

  const rec = await getFiredRecord(type, entityId);
  const targetStep = dueSteps[dueSteps.length - 1];
  if (rec.steps.has(targetStep)) return false;

  const isFinal = targetStep === finalStep;
  // Short-window safeguard: skip intermediate step if too close to previous step, ALWAYS fire final step
  if (!isFinal && rec.lastAt > 0 && (nowMs - rec.lastAt) < minSpacingMs) {
    rec.steps.add(targetStep); // mark skipped so we don't re-evaluate it
    return false;
  }

  const def = NOTIFICATION_CATALOG[type];
  const tpl = def?.templatesByPct?.[targetStep] || def?.phrases?.[0] || '{X} remaining';
  const timeLeft = formatCountdownTimeLeft(endTimeMs - nowMs);
  const body = tpl.replace(/\{X\}/g, timeLeft);

  await createNotification(
    userId,
    type,
    def?.title || '⏰ Reminder',
    body,
    {
      ...extraData,
      entity_id: String(entityId),
      step_pct: targetStep,
      time_left: timeLeft,
    },
    { exactBody: true }
  );

  dueSteps.forEach((s) => rec.steps.add(s));
  rec.lastAt = nowMs;
  return true;
};

// ─────────────────────────────────────────────────────────────────────────────
// 1. Daily Anchors (12:30 PM Love Fact + 9:00 PM Evening Play Nudge) & Quiet Flush
// ─────────────────────────────────────────────────────────────────────────────
const runDailyEngagementTick = async () => {
  try {
    await flushQuietHourQueues();

    const rules = await getNotificationRules();
    if (!rules.daily_love_fact_enabled && !rules.evening_play_nudge_enabled) return;

    const { data: profiles } = await supabase
      .from('profiles')
      .select('id, preferences');

    if (!profiles?.length) return;

    const now = new Date();
    const todayStart = new Date(Date.now() - 24 * HOUR).toISOString();

    // Preload today's card activity per room for smart Evening Nudge overrides
    const { data: activeRooms } = await supabase
      .from('rooms')
      .select('id, host_id, partner_id')
      .eq('status', 'ACTIVE');

    const partnerByUser = new Map();
    const roomByUser = new Map();
    (activeRooms || []).forEach((r) => {
      if (r.host_id && r.partner_id) {
        partnerByUser.set(r.host_id, r.partner_id);
        partnerByUser.set(r.partner_id, r.host_id);
        roomByUser.set(r.host_id, r.id);
        roomByUser.set(r.partner_id, r.id);
      }
    });

    const { data: recentSends } = await supabase
      .from('room_card_sends')
      .select('sender_id, receiver_id, sent_at, accepted_at, completed_by_receiver_at, seen_at')
      .gte('sent_at', todayStart);

    const activeActorsToday = new Set();
    (recentSends || []).forEach((s) => {
      if (s.sender_id) activeActorsToday.add(s.sender_id);
      if (s.accepted_at || s.completed_by_receiver_at || s.seen_at) activeActorsToday.add(s.receiver_id);
    });

    for (const p of profiles) {
      let prefs = p.preferences || {};
      if (typeof prefs === 'string') {
        try { prefs = JSON.parse(prefs); } catch { prefs = {}; }
      }
      if (!prefs?.push_token && !prefs?.fcm_token) continue;
      if (prefs?.notifications === false) continue;

      const tz = prefs?.timezone || rules.default_timezone || 'Asia/Kolkata';
      const local = getLocalTimeParts(tz, now);
      let prefsChanged = false;
      const nextPrefs = { ...prefs };

      // ── System 1: Daily Love Fact (12:30 PM local) ──────────────
      if (rules.daily_love_fact_enabled) {
        const dueLoveFact =
          local.hour > rules.daily_love_fact_hour ||
          (local.hour === rules.daily_love_fact_hour && local.minute >= rules.daily_love_fact_minute);

        if (dueLoveFact && nextPrefs.last_love_fact_date !== local.dateStr) {
          const prevIdx = Number.isInteger(nextPrefs.last_love_fact_idx) ? nextPrefs.last_love_fact_idx : -1;
          const nextIdx = (prevIdx + 1) % LOVE_FACTS.length;
          const factBody = LOVE_FACTS[nextIdx];

          await createNotification(
            p.id,
            'DAILY_LOVE_FACT',
            '💫 Daily Love Fact',
            factBody,
            { fact_index: nextIdx, date: local.dateStr, route: 'Main' },
            { exactBody: true, skipQuietHours: false }
          );

          nextPrefs.last_love_fact_idx = nextIdx;
          nextPrefs.last_love_fact_date = local.dateStr;
          prefsChanged = true;
        }
      }

      // ── System 2: Evening Play Nudge (9:00 PM local) ────────────
      if (rules.evening_play_nudge_enabled) {
        const dueEvening =
          local.hour > rules.evening_play_nudge_hour ||
          (local.hour === rules.evening_play_nudge_hour && local.minute >= rules.evening_play_nudge_minute);

        if (dueEvening && nextPrefs.last_evening_nudge_date !== local.dateStr) {
          const partnerId = partnerByUser.get(p.id);
          const partnerPlayedToday = partnerId && activeActorsToday.has(partnerId);

          let nudgeBody;
          let isOverride = false;
          if (partnerPlayedToday && EVENING_PLAY_EVENT_OVERRIDES.length > 0) {
            const ovIdx = Math.floor(Math.random() * EVENING_PLAY_EVENT_OVERRIDES.length);
            nudgeBody = EVENING_PLAY_EVENT_OVERRIDES[ovIdx];
            isOverride = true;
          } else {
            const recentIdxs = Array.isArray(nextPrefs.recent_evening_nudge_idxs)
              ? nextPrefs.recent_evening_nudge_idxs.slice(-Math.min(EVENING_PLAY_GENERAL.length - 1, rules.evening_nudge_no_repeat_days))
              : [];
            const candidates = EVENING_PLAY_GENERAL.map((_, i) => i).filter((i) => !recentIdxs.includes(i));
            const poolIdxs = candidates.length > 0 ? candidates : EVENING_PLAY_GENERAL.map((_, i) => i);
            const chosenIdx = poolIdxs[Math.floor(Math.random() * poolIdxs.length)];
            nudgeBody = EVENING_PLAY_GENERAL[chosenIdx];
            nextPrefs.recent_evening_nudge_idxs = [...recentIdxs, chosenIdx];
          }

          await createNotification(
            p.id,
            'EVENING_PLAY_NUDGE',
            '🌙 Evening Playtime',
            nudgeBody,
            {
              room_id: roomByUser.get(p.id) || null,
              partner_played_today: Boolean(isOverride),
              date: local.dateStr,
              route: 'Main',
            },
            { exactBody: true }
          );

          nextPrefs.last_evening_nudge_date = local.dateStr;
          prefsChanged = true;
        }
      }

      if (prefsChanged) {
        await supabase.from('profiles').update({ preferences: nextPrefs }).eq('id', p.id);
      }
    }
  } catch (err) {
    console.error('[Scheduler] runDailyEngagementTick error:', err.message);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// 2. Countdowns + Card Reminders + Expiry Sweep (Every 5 minutes)
// ─────────────────────────────────────────────────────────────────────────────
const checkCountdownsAndExpiry = async () => {
  try {
    const rules = await getNotificationRules();
    const now = new Date();
    const nowMs = now.getTime();
    const minSpacingMs = (rules.countdown_min_spacing_minutes || 30) * MINUTE;
    const t1 = rules.countdown_t1_steps || [50, 80, 95];
    const t2 = rules.countdown_t2_steps || [60, 90];
    const t3 = rules.countdown_t3_steps || [85];

    // Fetch active sends across SENT, WAITING, IN_PROGRESS, COMPLETED_BY_RECEIVER
    const { data: activeSends } = await supabase
      .from('room_card_sends')
      .select('id, room_id, sender_id, receiver_id, status, sent_at, accepted_at, completed_by_receiver_at, respond_deadline, penalty_deadline, reminder_count, reminder_sent_at, cards(name)')
      .in('status', ['SENT', 'WAITING', 'IN_PROGRESS', 'COMPLETED_BY_RECEIVER']);

    for (const send of (activeSends || [])) {
      const sentMs = new Date(send.sent_at).getTime();

      if (send.status === 'SENT' || send.status === 'WAITING') {
        const acceptEndMs = send.respond_deadline
          ? new Date(send.respond_deadline).getTime()
          : sentMs + (rules.card_accept_window_hours || 24) * HOUR;

        await evaluateCountdown({
          userId: send.receiver_id,
          type: 'COUNTDOWN_ACCEPT',
          entityId: send.id,
          startTimeMs: sentMs,
          endTimeMs: acceptEndMs,
          steps: t1,
          minSpacingMs,
          extraData: { send_id: send.id, room_id: send.room_id },
        });

        // Deflect countdown (Tier 2: 60%, 90%)
        const deflectEndMs = sentMs + (rules.card_deflect_window_hours || 24) * HOUR;
        await evaluateCountdown({
          userId: send.receiver_id,
          type: 'COUNTDOWN_DEFLECT',
          entityId: send.id,
          startTimeMs: sentMs,
          endTimeMs: deflectEndMs,
          steps: t2,
          minSpacingMs,
          extraData: { send_id: send.id, room_id: send.room_id },
        });
      }

      if (send.status === 'IN_PROGRESS') {
        const startMs = send.accepted_at ? new Date(send.accepted_at).getTime() : sentMs;
        const completeEndMs = send.penalty_deadline
          ? new Date(send.penalty_deadline).getTime()
          : startMs + (rules.card_complete_window_hours || 48) * HOUR;

        // Check expiration -> DARE_EXPIRED_FAILED
        if (nowMs >= completeEndMs) {
          await supabase
            .from('room_card_sends')
            .update({ status: 'PENALTY', penalty_triggered_at: now.toISOString() })
            .eq('id', send.id);

          await Promise.allSettled([
            createNotification(send.sender_id, 'DARE_EXPIRED_FAILED', null, null, { send_id: send.id, room_id: send.room_id }),
            createNotification(send.receiver_id, 'DARE_EXPIRED_FAILED', null, null, { send_id: send.id, room_id: send.room_id }),
          ]);
          continue;
        }

        // COUNTDOWN_COMPLETE (Tier 1: 50/80/95%)
        await evaluateCountdown({
          userId: send.receiver_id,
          type: 'COUNTDOWN_COMPLETE',
          entityId: send.id,
          startTimeMs: startMs,
          endTimeMs: completeEndMs,
          steps: t1,
          minSpacingMs,
          extraData: { send_id: send.id, room_id: send.room_id },
        });

        // Gentle CARD_REMINDER (max 3 per card, >= 4h apart)
        const maxRem = rules.card_reminder_max_per_card || 3;
        const remGapMs = (rules.card_reminder_gap_hours || 4) * HOUR;
        const lastRemMs = send.reminder_sent_at ? new Date(send.reminder_sent_at).getTime() : startMs;
        if ((send.reminder_count || 0) < maxRem && (nowMs - lastRemMs) >= remGapMs) {
          const res = await createNotification(
            send.receiver_id,
            'CARD_REMINDER',
            null,
            null,
            { send_id: send.id, room_id: send.room_id }
          );
          if (res) {
            await supabase
              .from('room_card_sends')
              .update({ reminder_sent_at: now.toISOString(), reminder_count: (send.reminder_count || 0) + 1 })
              .eq('id', send.id);
          }
        }
      }

      if (send.status === 'COMPLETED_BY_RECEIVER' && send.completed_by_receiver_at) {
        const compMs = new Date(send.completed_by_receiver_at).getTime();
        const confirmEndMs = compMs + (rules.card_confirm_window_hours || 24) * HOUR;
        await evaluateCountdown({
          userId: send.sender_id,
          type: 'COUNTDOWN_CONFIRM',
          entityId: send.id,
          startTimeMs: compMs,
          endTimeMs: confirmEndMs,
          steps: t2,
          minSpacingMs,
          extraData: { send_id: send.id, room_id: send.room_id },
        });
      }
    }

    // Active Rooms -> COUNTDOWN_ROOM (T1) & Expired -> ROOM_EXPIRED
    const { data: activeRooms } = await supabase
      .from('rooms')
      .select('id, host_id, partner_id, created_at, expires_at')
      .eq('status', 'ACTIVE');

    for (const room of (activeRooms || [])) {
      if (!room.expires_at) continue;
      const roomEndMs = new Date(room.expires_at).getTime();
      const roomStartMs = new Date(room.created_at).getTime();

      if (nowMs >= roomEndMs) {
        await supabase.from('rooms').update({ status: 'EXPIRED' }).eq('id', room.id);
        for (const uid of [room.host_id, room.partner_id].filter(Boolean)) {
          await createNotification(uid, 'ROOM_EXPIRED', null, null, { room_id: room.id });
        }
        continue;
      }

      for (const uid of [room.host_id, room.partner_id].filter(Boolean)) {
        await evaluateCountdown({
          userId: uid,
          type: 'COUNTDOWN_ROOM',
          entityId: `${room.id}:${uid}`,
          startTimeMs: roomStartMs,
          endTimeMs: roomEndMs,
          steps: t1,
          minSpacingMs,
          extraData: { room_id: room.id },
        });
      }
    }

    // Waiting Rooms -> COUNTDOWN_JOIN (T2)
    const { data: waitingRooms } = await supabase
      .from('rooms')
      .select('id, host_id, code, created_at')
      .eq('status', 'WAITING');

    for (const wRoom of (waitingRooms || [])) {
      const startMs = new Date(wRoom.created_at).getTime();
      const endMs = startMs + (rules.partner_join_window_hours || 48) * HOUR;
      await evaluateCountdown({
        userId: wRoom.host_id,
        type: 'COUNTDOWN_JOIN',
        entityId: wRoom.id,
        startTimeMs: startMs,
        endTimeMs: endMs,
        steps: t2,
        minSpacingMs,
        extraData: { room_id: wRoom.id, code: wRoom.code },
      });
    }

    // Active Send Bans -> COUNTDOWN_BAN_LIFT (T3: 85%)
    const { data: activeBans } = await supabase
      .from('user_send_bans')
      .select('id, user_id, room_id, created_at, banned_until')
      .eq('is_active', true);

    for (const ban of (activeBans || [])) {
      if (!ban.banned_until) continue;
      await evaluateCountdown({
        userId: ban.user_id,
        type: 'COUNTDOWN_BAN_LIFT',
        entityId: ban.id,
        startTimeMs: new Date(ban.created_at).getTime(),
        endTimeMs: new Date(ban.banned_until).getTime(),
        steps: t3,
        minSpacingMs,
        extraData: { room_id: ban.room_id, banned_until: ban.banned_until },
      });
    }
  } catch (err) {
    console.error('[Scheduler] checkCountdownsAndExpiry error:', err.message);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// 3. Inactivity Recovery Nudge (Day 1 / Day 3 / Day 7, then silent) + Partner Quiet
// ─────────────────────────────────────────────────────────────────────────────
const checkInactivityNudges = async () => {
  try {
    const rules = await getNotificationRules();
    if (!rules.inactivity_enabled) return;
    const escalationDays = [...(rules.inactivity_days || [1, 3, 7])].sort((a, b) => a - b);
    const maxDay = escalationDays[escalationDays.length - 1] || 7;

    const { data: rooms } = await supabase
      .from('rooms')
      .select('id, host_id, partner_id, created_at, updated_at, paired_at')
      .eq('status', 'ACTIVE');

    for (const room of (rooms || [])) {
      if (!room.partner_id) continue;

      for (const userId of [room.host_id, room.partner_id]) {
        // Idle timer resets whenever user sends OR completes a card
        const [{ data: lastSent }, { data: lastDone }] = await Promise.all([
          supabase.from('room_card_sends').select('sent_at').eq('room_id', room.id).eq('sender_id', userId).order('sent_at', { ascending: false }).limit(1),
          supabase.from('room_card_sends').select('completed_by_receiver_at').eq('room_id', room.id).eq('receiver_id', userId).not('completed_by_receiver_at', 'is', null).order('completed_by_receiver_at', { ascending: false }).limit(1),
        ]);

        const latestActivityIso = [
          lastSent?.[0]?.sent_at,
          lastDone?.[0]?.completed_by_receiver_at,
          room.paired_at,
          room.created_at,
        ].filter(Boolean).sort().pop();

        if (!latestActivityIso) continue;
        const idleDays = Math.floor((Date.now() - new Date(latestActivityIso).getTime()) / DAY);
        if (idleDays < escalationDays[0] || idleDays > maxDay) continue;

        // Match highest escalation milestone reached (e.g. Day 1, Day 3, Day 7)
        const matchedStep = [...escalationDays].reverse().find((d) => idleDays >= d);
        if (!matchedStep) continue;

        // Deduplicate: have we already fired this escalation step since latestActivityIso?
        const { data: priorNudges } = await supabase
          .from('notifications')
          .select('data')
          .eq('user_id', userId)
          .eq('type', 'INACTIVITY_NUDGE')
          .gte('created_at', latestActivityIso);

        const alreadyFiredSteps = new Set((priorNudges || []).map((n) => Number(n.data?.inactivity_day)));
        if (alreadyFiredSteps.has(matchedStep)) continue;

        let bodyText;
        if (matchedStep <= 1) bodyText = 'Your partner is waiting on you 💭';
        else if (matchedStep <= 3) bodyText = "It's been a few days… send a little something 💕";
        else bodyText = 'Your partner really misses you 💔 — one card brings you back';

        // Mix rotating angle on subsequent nudges
        if ((priorNudges || []).length > 0 && Math.random() < 0.5) {
          bodyText = INACTIVITY_ANGLE_POOL[(priorNudges.length) % INACTIVITY_ANGLE_POOL.length];
        }

        await createNotification(
          userId,
          'INACTIVITY_NUDGE',
          '💭 Miss Playing Together?',
          bodyText,
          { room_id: room.id, inactivity_day: matchedStep },
          { exactBody: true }
        );
      }

      // Partner inactive notification to host (if partner idle >= 48h)
      const threshold48h = new Date(Date.now() - 48 * HOUR).toISOString();
      const { data: partnerAct } = await supabase
        .from('room_card_sends')
        .select('sent_at')
        .or(`sender_id.eq.${room.partner_id},receiver_id.eq.${room.partner_id}`)
        .eq('room_id', room.id)
        .order('sent_at', { ascending: false })
        .limit(1);

      const pLast = partnerAct?.[0]?.sent_at || room.paired_at || room.updated_at || room.created_at;
      if (pLast && pLast <= threshold48h) {
        const { count: recentCount } = await supabase
          .from('notifications')
          .select('*', { count: 'exact', head: true })
          .eq('user_id', room.host_id)
          .eq('type', 'PARTNER_INACTIVE')
          .gte('created_at', threshold48h);

        if (!recentCount) {
          await createNotification(room.host_id, 'PARTNER_INACTIVE', null, null, { room_id: room.id });
        }
      }
    }
  } catch (err) {
    console.error('[Scheduler] checkInactivityNudges error:', err.message);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// 4. Streaks + Streak Countdown + Milestones + Level Up + Weekly Recap
// ─────────────────────────────────────────────────────────────────────────────
const checkStreaks = async () => {
  try {
    const rules = await getNotificationRules();
    const now = new Date();
    const dayStr = (d) => d.toISOString().slice(0, 10);
    const todayStr = dayStr(now);
    const prevDayStr = (s) => dayStr(new Date(new Date(s + 'T00:00:00.000Z').getTime() - DAY));
    const yesterdayStr = prevDayStr(todayStr);
    const dayStartIso = new Date(todayStr + 'T00:00:00.000Z').toISOString();

    const { data: activeRooms } = await supabase
      .from('rooms')
      .select('id, host_id, partner_id')
      .eq('status', 'ACTIVE');

    for (const room of (activeRooms || [])) {
      const userIds = [room.host_id, room.partner_id].filter(Boolean);

      for (const userId of userIds) {
        // Streak is derived from completed-card history (no counter column needed)
        const { data: sends } = await supabase
          .from('room_card_sends')
          .select('confirmed_at')
          .eq('room_id', room.id)
          .or('sender_id.eq.' + userId + ',receiver_id.eq.' + userId)
          .eq('status', 'COMPLETED')
          .not('confirmed_at', 'is', null)
          .order('confirmed_at', { ascending: false })
          .limit(120);

        const dates = new Set((sends || []).map((s) => dayStr(new Date(s.confirmed_at))));
        const hasToday = dates.has(todayStr);
        const hasYesterday = dates.has(yesterdayStr);
        const streakEndingAt = (endStr) => {
          let streak = 0;
          let cur = endStr;
          while (dates.has(cur)) { streak += 1; cur = prevDayStr(cur); }
          return streak;
        };
        const currentStreak = hasToday ? streakEndingAt(todayStr) : hasYesterday ? streakEndingAt(yesterdayStr) : 0;

        if (hasYesterday && !hasToday) {
          const { count: alreadyRisk } = await supabase
            .from('notifications')
            .select('*', { count: 'exact', head: true })
            .eq('user_id', userId)
            .eq('type', 'STREAK_AT_RISK')
            .gte('created_at', dayStartIso);

          if (!alreadyRisk) {
            await createNotification(userId, 'STREAK_AT_RISK', null, null, { room_id: room.id });
          }

          // Tier-1 COUNTDOWN_STREAK against local day end (self-deduping)
          const { data: profile } = await supabase
            .from('profiles')
            .select('preferences')
            .eq('id', userId)
            .single();
          const tz = profile?.preferences?.timezone || rules.default_timezone || 'Asia/Kolkata';
          const { hour, minute, dateStr } = getLocalTimeParts(tz, now);
          const elapsedDayMs = (hour * 60 + minute) * MINUTE;
          const dayStartMs = now.getTime() - elapsedDayMs;
          const dayEndMs = dayStartMs + DAY;

          await evaluateCountdown({
            userId,
            type: 'COUNTDOWN_STREAK',
            entityId: userId + ':' + dateStr,
            startTimeMs: dayStartMs,
            endTimeMs: dayEndMs,
            steps: rules.countdown_t1_steps || [50, 80, 95],
            minSpacingMs: (rules.countdown_min_spacing_minutes || 30) * MINUTE,
            extraData: { room_id: room.id, date: dateStr },
          });
        }

        // Daily streak milestone every 7 days (deduped via notifications history)
        if (currentStreak >= 7 && currentStreak % 7 === 0) {
          const { count: alreadyMilestone } = await supabase
            .from('notifications')
            .select('*', { count: 'exact', head: true })
            .eq('user_id', userId)
            .eq('type', 'DAILY_STREAK_MILESTONE')
            .eq('data->>streak_days', String(currentStreak));

          if (!alreadyMilestone) {
            await createNotification(userId, 'DAILY_STREAK_MILESTONE', null, null, {
              room_id: room.id,
              streak_days: currentStreak,
            });
          }
        }

        // Streak lost: no activity today or yesterday after a previous streak
        if (!hasToday && !hasYesterday && dates.size > 0) {
          const lastDateStr = [...dates].sort().pop();
          const gapStreak = streakEndingAt(lastDateStr);
          const lastTs = (sends || [])[0]?.confirmed_at;
          if (gapStreak >= 1 && lastTs) {
            const { count: alreadyLost } = await supabase
              .from('notifications')
              .select('*', { count: 'exact', head: true })
              .eq('user_id', userId)
              .eq('type', 'STREAK_LOST')
              .gte('created_at', lastTs);

            if (!alreadyLost) {
              await createNotification(userId, 'STREAK_LOST', null, null, {
                room_id: room.id,
                lost_streak: gapStreak,
              });
            }
          }
        }
      }
    }
  } catch (err) {
    console.error('[Scheduler] checkStreaks error:', err.message);
  }
};

const sendWeeklyRecap = async () => {
  try {
    if (new Date().getDay() !== 0) return;
    const weekAgo = new Date(Date.now() - 7 * DAY).toISOString();

    const { data: activeRooms } = await supabase
      .from('rooms')
      .select('id, host_id, partner_id')
      .eq('status', 'ACTIVE');

    for (const room of (activeRooms || [])) {
      const userIds = [room.host_id, room.partner_id].filter(Boolean);
      const { count: weeklyCompleted } = await supabase
        .from('room_card_sends')
        .select('*', { count: 'exact', head: true })
        .eq('room_id', room.id)
        .in('status', ['COMPLETED'])
        .gte('confirmed_at', weekAgo);

      for (const userId of userIds) {
        await createNotification(userId, 'WEEKLY_RECAP', null, null, {
          room_id: room.id,
          weekly_completed: weeklyCompleted || 0,
        });
      }
    }
  } catch (err) {
    console.error('[Scheduler] sendWeeklyRecap error:', err.message);
  }
};

const checkRelationshipMilestones = async () => {
  try {
    const { data: activeRooms } = await supabase
      .from('rooms')
      .select('id, host_id, partner_id, created_at, expiry_type')
      .eq('status', 'ACTIVE');

    for (const room of (activeRooms || [])) {
      if (!room.partner_id) continue;
      const daysActive = Math.floor((Date.now() - new Date(room.created_at)) / DAY);
      const milestones = [30, 60, 90, 180, 365];

      for (const milestone of milestones) {
        if (daysActive < milestone) continue;

        // Dedup via notifications history (no milestone column needed)
        const { count: alreadySent } = await supabase
          .from('notifications')
          .select('*', { count: 'exact', head: true })
          .eq('user_id', room.host_id)
          .in('type', ['RELATIONSHIP_MILESTONE', 'MONTHLY_JOURNEY'])
          .eq('data->>milestone_days', String(milestone))
          .eq('data->>room_id', room.id);

        if (alreadySent) continue;

        const notifyIds = [room.host_id, room.partner_id];
        for (const userId of notifyIds) {
          if (milestone === 30 && room.expiry_type === '30_DAYS') {
            await createNotification(userId, 'MONTHLY_JOURNEY', null, null, {
              room_id: room.id,
              milestone_days: 30,
            });
          } else {
            await createNotification(userId, 'RELATIONSHIP_MILESTONE', null, null, {
              room_id: room.id,
              milestone_days: milestone,
            });
          }
        }
      }
    }
  } catch (err) {
    console.error('[Scheduler] checkRelationshipMilestones error:', err.message);
  }
};

const checkCompletionMilestones = async () => {
  try {
    const { data: activeRooms } = await supabase
      .from('rooms')
      .select('id, host_id, partner_id')
      .eq('status', 'ACTIVE');

    const existsNotif = async (uid, type, dataEq) => {
      let q = supabase
        .from('notifications')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', uid)
        .eq('type', type);
      for (const [k, v] of Object.entries(dataEq)) {
        q = q.eq('data->>' + k, String(v));
      }
      const { count } = await q;
      return (count || 0) > 0;
    };

    for (const room of (activeRooms || [])) {
      const userIds = [room.host_id, room.partner_id].filter(Boolean);

      for (const userId of userIds) {
        const partnerId = userId === room.host_id ? room.partner_id : room.host_id;

        const { count: total } = await supabase
          .from('room_card_sends')
          .select('*', { count: 'exact', head: true })
          .eq('room_id', room.id)
          .or('sender_id.eq.' + userId + ',receiver_id.eq.' + userId);

        const { count: completed } = await supabase
          .from('room_card_sends')
          .select('*', { count: 'exact', head: true })
          .eq('room_id', room.id)
          .eq('status', 'COMPLETED')
          .or('sender_id.eq.' + userId + ',receiver_id.eq.' + userId);

        if (!total || total === 0) continue;
        const rate = Math.floor((completed / total) * 100);

        // Completion-rate milestones (deduped via notifications history)
        const rMilestones = [25, 50, 75, 100];
        for (const m of rMilestones) {
          if (rate < m) continue;
          if (await existsNotif(userId, 'COMPLETION_RATE_MILESTONE', { rate: m, room_id: room.id })) continue;

          await createNotification(userId, 'COMPLETION_RATE_MILESTONE', null, null, {
            room_id: room.id,
            rate: m,
          });
          if (partnerId && !(await existsNotif(partnerId, 'PARTNER_HIT_MILESTONE', { rate: m, room_id: room.id }))) {
            await createNotification(partnerId, 'PARTNER_HIT_MILESTONE', null, null, {
              room_id: room.id,
              rate: m,
            });
          }
        }

        // Elite couple tier check (>= 90% completion with >= 20 completed dares)
        if (completed >= 20 && rate >= 90) {
          const { count: alreadyTier } = await supabase
            .from('notifications')
            .select('*', { count: 'exact', head: true })
            .eq('user_id', userId)
            .eq('type', 'TOP_COUPLES_TIER')
            .contains('data', { room_id: room.id });

          if (!alreadyTier) {
            await createNotification(userId, 'TOP_COUPLES_TIER', null, null, { room_id: room.id });
          }
        }

        // Level up: every 10 completed dares (deduped via notifications history)
        const newLevel = Math.floor(completed / 10) + 1;
        if (newLevel > 1 && !(await existsNotif(userId, 'LEVEL_UP', { level: newLevel, room_id: room.id }))) {
          await createNotification(userId, 'LEVEL_UP', null, null, {
            room_id: room.id,
            level: newLevel,
          });
        }
      }
    }
  } catch (err) {
    console.error('[Scheduler] checkCompletionMilestones error:', err.message);
  }
};

// Overlap guard: if a tick is still running (slow/hung DB), skip the next one
// instead of piling up concurrent scans that exhaust the connection pool.
const runningJobs = new Set();
const guardJob = (name, fn) => async () => {
  if (runningJobs.has(name)) {
    console.warn('[Scheduler] Skipping overlapping run of ' + name);
    return;
  }
  runningJobs.add(name);
  try {
    await fn();
  } finally {
    runningJobs.delete(name);
  }
};

const startScheduledJobs = () => {
  if (schedulerStarted) return;
  schedulerStarted = true;
  console.log('[Scheduler] Starting v3.0 notification & daily engagement scheduler...');

  // 1-minute tick: quiet-hour flush + Daily Love Fact (12:30 PM) + Evening Nudge (9:00 PM)
  setInterval(guardJob('dailyEngagement', runDailyEngagementTick), MINUTE);

  // 5-minute tick: Countdown clocks (T1/T2/T3) + Card reminders + Expiry checks
  setInterval(guardJob('countdowns', checkCountdownsAndExpiry), 5 * MINUTE);

  // 1-hour tick: Inactivity escalation (Day 1/3/7) + Partner quiet
  setInterval(guardJob('inactivity', checkInactivityNudges), HOUR);

  // 6-hour tick: Streaks, Completion milestones, Level up
  setInterval(guardJob('streaks', checkStreaks), 6 * HOUR);
  setInterval(guardJob('completion', checkCompletionMilestones), 6 * HOUR);

  // 24-hour tick: Weekly recap & Relationship milestones
  setInterval(guardJob('weeklyRecap', sendWeeklyRecap), DAY);
  setInterval(guardJob('relationship', checkRelationshipMilestones), DAY);

  // Initial warmup sweep
  guardJob('dailyEngagement', runDailyEngagementTick)();
  guardJob('countdowns', checkCountdownsAndExpiry)();
  guardJob('streaks', checkStreaks)();
  guardJob('completion', checkCompletionMilestones)();
  guardJob('relationship', checkRelationshipMilestones)();

  console.log('[Scheduler] All v3.0 notification jobs started.');
};

module.exports = {
  startScheduledJobs,
  runDailyEngagementTick,
  checkCountdownsAndExpiry,
  checkInactivityNudges,
  checkStreaks,
  checkCompletionMilestones,
  checkRelationshipMilestones,
  sendWeeklyRecap,
  evaluateCountdown,
};
