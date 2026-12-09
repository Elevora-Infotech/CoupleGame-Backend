'use strict';

const { supabase } = require('../db/supabase');

const BASE_JOURNEY_PRICE = 299;

const throwError = (message, status = 400) => {
  const err = new Error(message);
  err.status = status;
  throw err;
};

const normalizeCode = (code) => String(code || '').trim().toUpperCase();

const isValidDiscountPercent = (pct) => {
  const num = Number(pct);
  return Number.isInteger(num) && num >= 10 && num <= 100 && num % 10 === 0;
};

const computeDiscountedPricing = (discountPercent, basePrice = BASE_JOURNEY_PRICE) => {
  const original = Number(basePrice) || BASE_JOURNEY_PRICE;
  const pct = Number(discountPercent);
  const discounted = pct >= 100 ? 0 : Math.max(1, Math.round(original * (1 - pct / 100)));
  return {
    original_price: original,
    discount_percent: pct,
    discounted_price: discounted,
    savings: original - discounted,
    product_id: pct >= 100 ? 'FREE_100_COUPON' : `soulshuffle_journey_d${pct}`,
  };
};

const listCoupons = async () => {
  const { data, error } = await supabase
    .from('coupons')
    .select('*')
    .order('created_at', { ascending: false });

  if (error) throwError(error.message, 400);
  return (data || []).map((c) => ({
    ...c,
    ...computeDiscountedPricing(c.discount_percent, BASE_JOURNEY_PRICE),
  }));
};

const createCoupon = async ({ code, discount_percent, max_uses = null, expires_at = null }) => {
  const cleanCode = normalizeCode(code);
  if (!/^[A-Z0-9_-]{3,24}$/.test(cleanCode)) {
    throwError('Coupon code must be 3-24 characters (A-Z, 0-9, _ or -).', 400);
  }

  const pct = Number(discount_percent);
  if (!isValidDiscountPercent(pct)) {
    throwError('Discount must be a multiple of 10% between 10% and 100% (10, 20, ..., 100).', 400);
  }

  let parsedMaxUses = null;
  if (max_uses !== null && max_uses !== undefined && max_uses !== '') {
    parsedMaxUses = Number(max_uses);
    if (!Number.isInteger(parsedMaxUses) || parsedMaxUses < 1) {
      throwError('max_uses must be a positive integer.', 400);
    }
  }

  let parsedExpiresAt = null;
  if (expires_at) {
    const d = new Date(expires_at);
    if (Number.isNaN(d.getTime())) {
      throwError('Invalid expires_at date.', 400);
    }
    parsedExpiresAt = d.toISOString();
  }

  const { data, error } = await supabase
    .from('coupons')
    .insert([{
      code: cleanCode,
      discount_percent: pct,
      max_uses: parsedMaxUses,
      expires_at: parsedExpiresAt,
      is_active: true,
    }])
    .select('*')
    .single();

  if (error) {
    if (error.code === '23505') throwError(`Coupon "${cleanCode}" already exists.`, 409);
    throwError(error.message, 400);
  }

  return {
    ...data,
    ...computeDiscountedPricing(data.discount_percent, BASE_JOURNEY_PRICE),
  };
};

const toggleCoupon = async (id, isActive) => {
  const { data, error } = await supabase
    .from('coupons')
    .update({ is_active: Boolean(isActive), updated_at: new Date().toISOString() })
    .eq('id', id)
    .select('*')
    .single();

  if (error || !data) throwError('Coupon not found.', 404);
  return data;
};

const deleteCoupon = async (id) => {
  const { error } = await supabase.from('coupons').delete().eq('id', id);
  if (error) throwError(error.message, 400);
  return { deleted: true, id };
};

const validateCoupon = async ({ code, basePrice = BASE_JOURNEY_PRICE }) => {
  const cleanCode = normalizeCode(code);
  // Reject malformed codes immediately before hitting DB
  if (!/^[A-Z0-9_-]{3,24}$/.test(cleanCode)) {
    throwError('Invalid or expired coupon code.', 400);
  }

  const { data: coupon, error } = await supabase
    .from('coupons')
    .select('id, code, discount_percent, max_uses, used_count, expires_at, is_active')
    .eq('code', cleanCode)
    .eq('is_active', true)
    .maybeSingle();

  if (error) throwError('Unable to validate coupon.', 400);
  if (!coupon) throwError('Invalid or expired coupon code.', 400);
  if (coupon.expires_at && new Date(coupon.expires_at).getTime() <= Date.now()) {
    throwError('Invalid or expired coupon code.', 400);
  }
  if (coupon.max_uses !== null && coupon.used_count >= coupon.max_uses) {
    throwError('Invalid or expired coupon code.', 400);
  }

  return {
    valid: true,
    id: coupon.id,
    code: coupon.code,
    ...computeDiscountedPricing(coupon.discount_percent, basePrice),
  };
};

const incrementCouponUsage = async (code) => {
  const cleanCode = normalizeCode(code);
  if (!cleanCode) return null;
  const { data: coupon } = await supabase
    .from('coupons')
    .select('id, used_count')
    .eq('code', cleanCode)
    .maybeSingle();
  if (!coupon) return null;
  await supabase
    .from('coupons')
    .update({ used_count: (coupon.used_count || 0) + 1, updated_at: new Date().toISOString() })
    .eq('id', coupon.id);
  return true;
};

module.exports = {
  BASE_JOURNEY_PRICE,
  isValidDiscountPercent,
  computeDiscountedPricing,
  listCoupons,
  createCoupon,
  toggleCoupon,
  deleteCoupon,
  validateCoupon,
  incrementCouponUsage,
};
