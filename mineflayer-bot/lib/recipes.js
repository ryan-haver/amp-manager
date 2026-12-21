'use strict';

/**
 * minecraft-data exposes `recipes` as an object keyed by result item id, each
 * value an array of recipe variants: { "278": [{ inShape, result }, ...] }.
 * These helpers also accept a flat array so callers need not care.
 */

function recipeList(recipes) {
  if (!recipes) return [];
  if (Array.isArray(recipes)) return recipes;
  return Object.values(recipes).flatMap(variants => (Array.isArray(variants) ? variants : []));
}

function countRecipes(recipes) {
  return recipeList(recipes).length;
}

function recipesForItem(recipes, itemId) {
  if (!recipes) return [];
  if (Array.isArray(recipes)) return recipes.filter(recipe => recipe && recipe.result && recipe.result.id === itemId);
  const variants = recipes[itemId];
  return Array.isArray(variants) ? variants : [];
}

function ingredientCount(recipe) {
  if (!recipe) return 0;
  if (Array.isArray(recipe.inShape)) return recipe.inShape.flat().filter(slot => slot !== null && slot !== undefined).length;
  if (Array.isArray(recipe.ingredients)) return recipe.ingredients.length;
  return 0;
}

module.exports = { countRecipes, recipesForItem, ingredientCount };
