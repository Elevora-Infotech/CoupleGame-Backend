'use strict';

const couponService = require('../services/couponService');

const listCoupons = async (req, res, next) => {
  try {
    const coupons = await couponService.listCoupons();
    res.status(200).json({ status: 'success', data: { coupons } });
  } catch (err) {
    next(err);
  }
};

const createCoupon = async (req, res, next) => {
  try {
    const coupon = await couponService.createCoupon(req.body || {});
    res.status(201).json({ status: 'success', data: { coupon } });
  } catch (err) {
    next(err);
  }
};

const toggleCoupon = async (req, res, next) => {
  try {
    const coupon = await couponService.toggleCoupon(req.params.id, req.body?.is_active);
    res.status(200).json({ status: 'success', data: { coupon } });
  } catch (err) {
    next(err);
  }
};

const deleteCoupon = async (req, res, next) => {
  try {
    const result = await couponService.deleteCoupon(req.params.id);
    res.status(200).json({ status: 'success', data: result });
  } catch (err) {
    next(err);
  }
};

const validateCoupon = async (req, res, next) => {
  try {
    const { code, basePrice } = req.body || {};
    const result = await couponService.validateCoupon({ code, basePrice });
    res.status(200).json({ status: 'success', data: result });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  listCoupons,
  createCoupon,
  toggleCoupon,
  deleteCoupon,
  validateCoupon,
};
