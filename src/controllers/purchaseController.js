'use strict';
const purchaseService = require('../services/purchaseService');
const couponService = require('../services/couponService');

const verifyPurchase = async (req, res, next) => {
  try {
    const result = await purchaseService.processWebhookPurchase(req.body);
    res.status(200).json({ status: 'success', data: result });
  } catch (error) { next(error); }
};

const getPurchaseHistory = async (req, res, next) => {
  try {
    const purchases = await purchaseService.getUserPurchaseHistory(req.user.id);
    res.status(200).json({ status: 'success', data: { purchases } });
  } catch (error) { next(error); }
};
const fulfillPack = async (req, res, next) => {
  try {
    const result = await purchaseService.fulfillPack(req.user.id, req.body || {});
    res.status(200).json({ status: 'success', data: result });
  } catch (error) { next(error); }
};

const mockBypassPurchase = async (req, res, next) => {
  try {
    const { bundleId, planId } = req.body;
    const result = await purchaseService.mockBypassPurchase(req.user.id, bundleId, planId);
    res.status(200).json({ status: 'success', data: result });
  } catch (error) { next(error); }
};

const activateMembership = async (req, res, next) => {
  try {
    const { planId, productId, paymentSource, transactionId, couponCode } = req.body;
    const result = await purchaseService.activateMembershipPurchase({
      userId: req.user.id,
      planId: planId || 'monthly',
      productId: productId || 'soulshuffle_monthly_99',
      paymentSource: paymentSource || 'google_play',
      transactionId,
    });
    if (couponCode) {
      await couponService.incrementCouponUsage(couponCode).catch(() => {});
    }
    res.status(200).json({ status: 'success', data: result });
  } catch (error) { next(error); }
};

const checkVipStatus = async (req, res, next) => {
  try {
    const result = await purchaseService.checkUserVipStatus(req.user.id);
    res.status(200).json({ status: 'success', data: result });
  } catch (error) { next(error); }
};

module.exports = { verifyPurchase, getPurchaseHistory, mockBypassPurchase, activateMembership, checkVipStatus, fulfillPack };
