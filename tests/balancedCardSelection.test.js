'use strict';

const { selectBalancedUniqueCards } = require('../src/utils/balancedCardSelection');

const buildPool = (numCategories = 8, cardsPerCategory = 95) => {
  const pool = [];
  for (let c = 1; c <= numCategories; c++) {
    for (let i = 1; i <= cardsPerCategory; i++) {
      pool.push({
        card_id: `cat${c}-card${i}`,
        cards: { category_id: `cat${c}`, is_active: true },
      });
    }
  }
  return pool;
};

const countByCategory = (cardIds, pool) => {
  const catLookup = new Map(pool.map((r) => [r.card_id, r.cards.category_id]));
  const counts = new Map();
  for (const r of pool) {
    if (!counts.has(r.cards.category_id)) counts.set(r.cards.category_id, 0);
  }
  for (const id of cardIds) {
    const cat = catLookup.get(id);
    counts.set(cat, (counts.get(cat) || 0) + 1);
  }
  return counts;
};

describe('selectBalancedUniqueCards', () => {
  test('30-day room (30 cards across 8 categories): max-min <= 1 on 200 runs, zero duplicates', () => {
    const pool = buildPool(8, 95);
    for (let run = 0; run < 200; run++) {
      const picked = selectBalancedUniqueCards({ poolRows: pool, count: 30 });
      expect(picked.length).toBe(30);
      expect(new Set(picked).size).toBe(30);

      const counts = Array.from(countByCategory(picked, pool).values());
      const min = Math.min(...counts);
      const max = Math.max(...counts);
      expect(min).toBe(3);
      expect(max).toBe(4);
      expect(max - min).toBeLessThanOrEqual(1);
    }
  });

  test('7-day room (7 cards across 8 categories): 7 categories get 1, 1 gets 0 (max-min = 1)', () => {
    const pool = buildPool(8, 20);
    for (let run = 0; run < 200; run++) {
      const picked = selectBalancedUniqueCards({ poolRows: pool, count: 7 });
      expect(picked.length).toBe(7);
      expect(new Set(picked).size).toBe(7);

      const counts = Array.from(countByCategory(picked, pool).values());
      expect(Math.min(...counts)).toBe(0);
      expect(Math.max(...counts)).toBe(1);
    }
  });

  test('3-card Shuffle Pack across 8 categories: always picks 3 distinct categories', () => {
    const pool = buildPool(8, 95);
    for (let run = 0; run < 100; run++) {
      const picked = selectBalancedUniqueCards({ poolRows: pool, count: 3 });
      expect(picked.length).toBe(3);
      const nonZero = Array.from(countByCategory(picked, pool).values()).filter((v) => v > 0);
      expect(nonZero).toEqual([1, 1, 1]);
    }
  });

  test('Host & Partner in same room: zero overlap AND both category-balanced', () => {
    const pool = buildPool(8, 95);
    for (let run = 0; run < 50; run++) {
      const hostCards = selectBalancedUniqueCards({ poolRows: pool, count: 30 });
      const partnerCards = selectBalancedUniqueCards({
        poolRows: pool,
        partnerCardSet: new Set(hostCards),
        count: 30,
      });

      expect(partnerCards.length).toBe(30);
      const hostSet = new Set(hostCards);
      const overlap = partnerCards.filter((id) => hostSet.has(id));
      expect(overlap.length).toBe(0);

      const partnerCounts = Array.from(countByCategory(partnerCards, pool).values());
      expect(Math.max(...partnerCounts) - Math.min(...partnerCounts)).toBeLessThanOrEqual(1);
    }
  });

  test('100% unique rule: never repeats owned cards while unseen cards remain across rooms', () => {
    const pool = buildPool(8, 12); // 96 total cards
    const owned = new Set();

    // 3 rooms x 30 = 90 cards -> ALL 90 must be completely unique!
    for (let room = 0; room < 3; room++) {
      const picked = selectBalancedUniqueCards({ poolRows: pool, ownedSet: owned, count: 30 });
      expect(picked.length).toBe(30);
      for (const id of picked) {
        expect(owned.has(id)).toBe(false);
        owned.add(id);
      }
      const counts = Array.from(countByCategory(picked, pool).values());
      expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
    }
    expect(owned.size).toBe(90);

    // Next draw of 30: must take all remaining 6 unseen cards first, then fill 24 from old cleanly balanced
    const fourth = selectBalancedUniqueCards({ poolRows: pool, ownedSet: owned, count: 30 });
    expect(fourth.length).toBe(30);
    expect(new Set(fourth).size).toBe(30);
    const unseenPicked = fourth.filter((id) => !owned.has(id));
    expect(unseenPicked.length).toBe(6);

    const fourthCounts = Array.from(countByCategory(fourth, pool).values());
    expect(Math.max(...fourthCounts) - Math.min(...fourthCounts)).toBeLessThanOrEqual(1);
  });
});
