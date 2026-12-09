'use strict';

/**
 * Fisher-Yates shuffle returning a new array copy.
 */
const shuffle = (arr) => {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

/**
 * Select `count` cards preserving 100% unique + partner-exclusion priority tiers
 * while balancing selection evenly across all available categories (at most 1 card
 * difference between any two categories when pool supply permits).
 *
 * Priority order:
 *   1) Unseen cards NOT in partner's room deck
 *   2) Unseen cards (fallback if unseen non-partner cards run out)
 *   3) Previously received cards NOT in partner's room deck (only after ALL unseen cards exhausted)
 *   4) Previously received cards in partner's room deck (final fallback)
 */
const selectBalancedUniqueCards = ({
  poolRows,
  ownedSet = new Set(),
  partnerCardSet = new Set(),
  count,
  getCardId = (r) => r.card_id,
  getCategoryId = (r) => r.cards?.category_id,
}) => {
  if (!Array.isArray(poolRows) || poolRows.length === 0 || !count || count <= 0) {
    return [];
  }

  // Deduplicate pool rows by cardId in case joins ever produce duplicates
  const seenInPool = new Set();
  const uniquePool = [];
  for (const row of poolRows) {
    const id = getCardId(row);
    if (!id || seenInPool.has(id)) continue;
    seenInPool.add(id);
    uniquePool.push(row);
  }

  const effectiveCount = Math.min(count, uniquePool.length);
  const categoryCounts = new Map();

  for (const row of uniquePool) {
    const catId = getCategoryId(row) || '__uncategorized__';
    if (!categoryCounts.has(catId)) {
      categoryCounts.set(catId, 0);
    }
  }

  // Classify strictly into the 4 unique / partner-exclusion tiers
  const newCards = uniquePool.filter((r) => !ownedSet.has(getCardId(r)));
  const oldCards = uniquePool.filter((r) =>  ownedSet.has(getCardId(r)));

  const tiers = [
    newCards.filter((r) => !partnerCardSet.has(getCardId(r))),
    newCards.filter((r) =>  partnerCardSet.has(getCardId(r))),
    oldCards.filter((r) => !partnerCardSet.has(getCardId(r))),
    oldCards.filter((r) =>  partnerCardSet.has(getCardId(r))),
  ];

  const selected = [];

  for (const tierRows of tiers) {
    if (selected.length >= effectiveCount) break;
    if (!tierRows.length) continue;

    // Shuffle inside tier and group into per-category queues
    const shuffledTier = shuffle(tierRows);
    const buckets = new Map();
    for (const row of shuffledTier) {
      const catId = getCategoryId(row) || '__uncategorized__';
      if (!buckets.has(catId)) buckets.set(catId, []);
      buckets.get(catId).push(row);
    }

    // Randomize category tie-breaking order each draw so no category always gets remainder
    const catOrder = shuffle(Array.from(buckets.keys()));

    while (selected.length < effectiveCount) {
      let bestCat = null;
      let minCount = Infinity;

      for (const catId of catOrder) {
        const q = buckets.get(catId);
        if (!q || q.length === 0) continue;
        const currentCount = categoryCounts.get(catId) || 0;
        if (currentCount < minCount) {
          minCount = currentCount;
          bestCat = catId;
        }
      }

      if (bestCat === null) break; // Tier exhausted; continue to next tier

      const chosen = buckets.get(bestCat).pop();
      selected.push(getCardId(chosen));
      categoryCounts.set(bestCat, minCount + 1);
    }
  }

  return shuffle(selected).slice(0, effectiveCount);
};

module.exports = {
  shuffle,
  selectBalancedUniqueCards,
};
