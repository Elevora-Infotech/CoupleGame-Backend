'use strict';

const express = require('express');
const router = express.Router();
const ctrl = require('../controllers/couponController');
const { adminProtect } = require('../middlewares/adminMiddleware');
const { requireCategory, ACTION_CATEGORIES } = require('../middlewares/adminRbac');

router.use(adminProtect);

router.get('/', requireCategory(ACTION_CATEGORIES.READ_OPERATIONS), ctrl.listCoupons);
router.post('/', requireCategory(ACTION_CATEGORIES.FINANCIAL_OPERATIONS), ctrl.createCoupon);
router.patch('/:id/toggle', requireCategory(ACTION_CATEGORIES.FINANCIAL_OPERATIONS), ctrl.toggleCoupon);
router.delete('/:id', requireCategory(ACTION_CATEGORIES.FINANCIAL_OPERATIONS), ctrl.deleteCoupon);

module.exports = router;
