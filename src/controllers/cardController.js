const cardService = require('../services/cardService');

const getAllCards = async (req, res, next) => {
  try {
    const json = await cardService.getAllCardsJson();
    res.status(200).type('application/json').send(json);
  } catch (error) {
    next(error);
  }
};

/**
 * Fetch the entire organized catalog of card categories and cards.
 * Formatted perfectly for CSS rendering on the frontend.
 */
const getCatalog = async (req, res, next) => {
  try {
    const json = await cardService.getCatalogJson();
    res.status(200).type('application/json').send(json);
  } catch (error) {
    next(error);
  }
};

const getCategories = async (req, res, next) => {
  try {
    const json = await cardService.getCategoriesJson();
    res.status(200).type('application/json').send(json);
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getCatalog,
  getAllCards,
  getCategories,
};
