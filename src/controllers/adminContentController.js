'use strict';

/**
 * @file   adminContentController.js
 * @desc   Controller for Content Management (Cards, Categories, Bundles)
 */

const adminContentService = require('../services/adminContentService');

const getCardsCatalog = async (req, res, next) => {
  try {
    const { page, limit, categoryId, cardType, spiceLevel, status, search } = req.query;
    const result = await adminContentService.getCardsCatalog({
      page,
      limit,
      categoryId,
      cardType,
      spiceLevel,
      status,
      search,
    });
    res.status(200).json({ status: 'success', data: result });
  } catch (err) {
    next(err);
  }
};

const getCardById = async (req, res, next) => {
  try {
    const { id } = req.params;
    const result = await adminContentService.getCardById(id);
    res.status(200).json({ status: 'success', data: result });
  } catch (err) {
    next(err);
  }
};

const createCard = async (req, res, next) => {
  try {
    const { name, prompt, categoryId, cardType, spiceLevel, timerHours, penaltyPrompt, reason } = req.body;
    const result = await adminContentService.createCard({
      name,
      prompt,
      categoryId,
      cardType,
      spiceLevel,
      timerHours,
      penaltyPrompt,
      admin: req.admin,
      reason,
    });
    res.status(201).json({ status: 'success', data: result });
  } catch (err) {
    next(err);
  }
};

const updateCard = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { name, prompt, categoryId, spiceLevel, timerHours, penaltyPrompt, isActive, reason } = req.body;
    const result = await adminContentService.updateCard({
      cardId: id,
      name,
      prompt,
      categoryId,
      spiceLevel,
      timerHours,
      penaltyPrompt,
      isActive,
      admin: req.admin,
      reason,
    });
    res.status(200).json({ status: 'success', data: result });
  } catch (err) {
    next(err);
  }
};

const toggleCardStatus = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { isActive, reason } = req.body;
    const result = await adminContentService.toggleCardStatus({
      cardId: id,
      isActive,
      admin: req.admin,
      reason,
    });
    res.status(200).json({ status: 'success', data: result });
  } catch (err) {
    next(err);
  }
};

const getCategories = async (req, res, next) => {
  try {
    const result = await adminContentService.getCategories();
    res.status(200).json({ status: 'success', data: { categories: result } });
  } catch (err) {
    next(err);
  }
};

const updateCategory = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { name, themeColor, description, isActive, reason } = req.body;
    const result = await adminContentService.updateCategory({
      categoryId: id,
      name,
      themeColor,
      description,
      isActive,
      admin: req.admin,
      reason,
    });
    res.status(200).json({ status: 'success', data: result });
  } catch (err) {
    next(err);
  }
};

const getContentVersionDiffs = async (req, res, next) => {
  try {
    const { limit } = req.query;
    const result = await adminContentService.getContentVersionDiffs({ limit: Number(limit) || 50 });
    res.status(200).json({ status: 'success', data: { diffs: result } });
  } catch (err) {
    next(err);
  }
};

const createBulkCards = async (req, res, next) => {
  try {
    const { cards, defaultCategoryId } = req.body;
    const result = await adminContentService.createBulkCards({
      cards,
      defaultCategoryId,
      admin: req.admin,
    });
    res.status(201).json({ status: 'success', data: result });
  } catch (err) {
    next(err);
  }
};

const deleteCard = async (req, res, next) => {
  try {
    const { id } = req.params;
    const result = await adminContentService.deleteCard({
      cardId: id,
      admin: req.admin,
    });
    res.status(200).json({ status: 'success', data: result });
  } catch (err) {
    next(err);
  }
};

const { supabase } = require('../db/supabase');

const sharp = require('sharp');

const uploadCategoryImage = async (req, res, next) => {
  try {
    const { filename, mimeType, base64, categoryId } = req.body;
    if (!base64) {
      return res.status(400).json({ status: 'error', message: 'Image data is required.' });
    }
    const cleanBase64 = base64.replace(/^data:[^;]+;base64,/, '');
    const rawBuffer = Buffer.from(cleanBase64, 'base64');

    // Compress to lightweight WebP (~60-150 KB) without visible quality loss
    let uploadBuffer = rawBuffer;
    let contentType = mimeType || 'image/png';
    let ext = (filename?.split('.').pop() || 'png').replace(/[^a-zA-Z0-9]/g, '');
    try {
      uploadBuffer = await sharp(rawBuffer)
        .rotate()
        .resize(800, 800, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 84 })
        .toBuffer();
      contentType = 'image/webp';
      ext = 'webp';
    } catch (sharpErr) {
      console.warn('[uploadCategoryImage] sharp fallback to raw buffer:', sharpErr.message);
    }

    const filePath = `categories/${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const bucket = 'category-images';

    await supabase.storage.createBucket(bucket, { public: true }).catch(() => {});

    const { error: uploadErr } = await supabase.storage
      .from(bucket)
      .upload(filePath, uploadBuffer, {
        contentType,
        upsert: true,
      });

    if (uploadErr) {
      return res.status(400).json({ status: 'error', message: uploadErr.message });
    }

    const { data: pub } = supabase.storage.from(bucket).getPublicUrl(filePath);
    if (categoryId) {
      await supabase
        .from('card_categories')
        .update({ icon_url: pub.publicUrl })
        .eq('id', categoryId);
    }
    res.status(200).json({ status: 'success', data: { icon_url: pub.publicUrl } });
  } catch (err) {
    next(err);
  }
};

const getDeflectCards = async (req, res, next) => {
  try {
    const deflect_cards = await adminContentService.getDeflectCardsAdmin();
    res.status(200).json({ status: 'success', data: { deflect_cards } });
  } catch (err) {
    next(err);
  }
};

const updateDeflectCard = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { name, power_description } = req.body;
    const result = await adminContentService.updateDeflectCardAdmin({
      cardId: id,
      name,
      power_description,
      admin: req.admin,
    });
    res.status(200).json({ status: 'success', data: result });
  } catch (err) {
    next(err);
  }
};

const toggleDeflectCard = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { isActive } = req.body;
    const result = await adminContentService.toggleDeflectCardAdmin({
      cardId: id,
      isActive,
      admin: req.admin,
    });
    res.status(200).json({ status: 'success', data: result });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getCardsCatalog,
  getCardById,
  createCard,
  createBulkCards,
  updateCard,
  deleteCard,
  toggleCardStatus,
  getCategories,
  updateCategory,
  getContentVersionDiffs,
  uploadCategoryImage,
  getDeflectCards,
  updateDeflectCard,
  toggleDeflectCard,
};
