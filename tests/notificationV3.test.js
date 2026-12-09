'use strict';

const {
  NOTIFICATION_CATALOG,
  LOVE_FACTS,
  EVENING_PLAY_GENERAL,
  EVENING_PLAY_EVENT_OVERRIDES,
  INACTIVITY_ANGLE_POOL,
  DEFAULT_NOTIFICATION_RULES,
} = require('../src/constants/notificationCatalog');
const { sanitizeRules } = require('../src/services/notificationRulesService');
const {
  isInQuietHours,
  formatCountdownTimeLeft,
  pickRotatingPhrase,
} = require('../src/services/notificationService');

describe('Notification & Daily Engagement Spec v3.0', () => {
  test('All 65+ catalogue definitions have valid tier, class, route, and phrases', () => {
    const validTiers = new Set(['solo', 'mergeable']);
    const validClasses = new Set(['active_play', 'unsolicited', 'time_critical', 'milestone', 'admin']);
    const validRoutes = new Set(['Main', 'History', 'Store', 'CoinToss', 'Profile', 'Popup']);

    const entries = Object.entries(NOTIFICATION_CATALOG);
    expect(entries.length).toBeGreaterThanOrEqual(63);

    for (const [type, def] of entries) {
      expect(validTiers.has(def.tier)).toBe(true);
      expect(validClasses.has(def.class)).toBe(true);
      expect(validRoutes.has(def.route)).toBe(true);
      if (type !== 'MANUAL_BROADCAST' && type !== 'MANUAL_SINGLE') {
        expect(Array.isArray(def.phrases)).toBe(true);
        expect(def.phrases.length).toBeGreaterThanOrEqual(1);
      }
    }
  });

  test('Daily Engagement libraries match Spec v3.0 counts (60 Love Facts, 10+4 Evening, 5 Angles)', () => {
    expect(LOVE_FACTS.length).toBe(60);
    expect(EVENING_PLAY_GENERAL.length).toBe(10);
    expect(EVENING_PLAY_EVENT_OVERRIDES.length).toBe(4);
    expect(INACTIVITY_ANGLE_POOL.length).toBe(5);
  });

  test('pickRotatingPhrase never repeats the exact same index back-to-back', () => {
    const phrases = NOTIFICATION_CATALOG.CARD_RECEIVED.phrases;
    let lastText = null;
    for (let i = 0; i < 100; i++) {
      const picked = pickRotatingPhrase('user-test-1', 'CARD_RECEIVED', phrases);
      expect(picked.text).toBeTruthy();
      expect(picked.text).not.toBe(lastText);
      lastText = picked.text;
    }
  });

  test('Quiet hours (11 PM - 8 AM) properly detect local night vs day in Asia/Kolkata', () => {
    const rules = { ...DEFAULT_NOTIFICATION_RULES, quiet_hours_enabled: true, quiet_hours_start_hour: 23, quiet_hours_end_hour: 8 };
    // 11:30 PM IST = 18:00 UTC
    expect(isInQuietHours(rules, 'Asia/Kolkata', new Date('2026-12-09T18:00:00Z'))).toBe(true);
    // 07:30 AM IST = 02:00 UTC
    expect(isInQuietHours(rules, 'Asia/Kolkata', new Date('2026-12-09T02:00:00Z'))).toBe(true);
    // 08:30 AM IST = 03:00 UTC
    expect(isInQuietHours(rules, 'Asia/Kolkata', new Date('2026-12-09T03:00:00Z'))).toBe(false);
    // 12:30 PM IST = 07:00 UTC
    expect(isInQuietHours(rules, 'Asia/Kolkata', new Date('2026-12-09T07:00:00Z'))).toBe(false);
  });

  test('formatCountdownTimeLeft renders clean human duration and never percentages', () => {
    expect(formatCountdownTimeLeft(45 * 60 * 1000)).toBe('45m');
    expect(formatCountdownTimeLeft(2.5 * 60 * 60 * 1000)).toBe('2h 30m');
    expect(formatCountdownTimeLeft(26 * 60 * 60 * 1000)).toBe('1d 2h');
    expect(formatCountdownTimeLeft(45 * 60 * 1000)).not.toContain('%');
  });

  test('sanitizeRules clamps out-of-range Admin edits cleanly', () => {
    const cleaned = sanitizeRules({
      unsolicited_daily_cap: 50,
      bundling_window_seconds: 1,
      quiet_hours_start_hour: 23,
      quiet_hours_end_hour: 8,
      inactivity_days: [7, 1, 3, 3],
    });
    expect(cleaned.unsolicited_daily_cap).toBe(20);
    expect(cleaned.bundling_window_seconds).toBe(5);
    expect(cleaned.inactivity_days).toEqual([1, 3, 7]);
  });
});
