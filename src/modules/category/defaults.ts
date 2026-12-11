interface DefaultSubCategory {
  name: string;
}

/**
 * Groups every budget starts with, in their order (HAN-166). `key` is stored
 * as `category_groups.template_key`: never change or reuse one.
 */
export const DEFAULT_CATEGORY_GROUPS = [
  { key: 'groceries', name: 'Groceries' },
  { key: 'eating_out', name: 'Eating Out' },
  { key: 'household_chemicals', name: 'Household Chemicals & Care' },
  { key: 'home', name: 'Home' },
  { key: 'health', name: 'Health' },
  { key: 'pets', name: 'Pets' },
  { key: 'clothing_leisure', name: 'Clothing & Leisure' },
  { key: 'electronics', name: 'Electronics' },
  { key: 'other', name: 'Other' },
] as const;

export type DefaultGroupKey = (typeof DEFAULT_CATEGORY_GROUPS)[number]['key'];

export interface DefaultCategoryNode {
  name: string;
  group: DefaultGroupKey;
  subCategories: DefaultSubCategory[];
}

const category = (
  name: string,
  group: DefaultGroupKey,
  subCategories: string[],
): DefaultCategoryNode => ({
  name,
  group,
  subCategories: subCategories.map((n) => ({ name: n })),
});

export const DEFAULT_CATEGORY_TREE: readonly DefaultCategoryNode[] = [
  // Groceries
  category('Bread', 'groceries', [
    'pita',
    'bun',
    'galettes',
    'baguette',
    'rolls',
    'pastries',
  ]),
  category('Dairy', 'groceries', [
    'milk',
    'cheese',
    'yogurt',
    'butter',
    'cream',
    'sour cream',
    'cottage cheese',
    'eggs',
  ]),
  category('Fruits', 'groceries', [
    'apples',
    'bananas',
    'citrus',
    'berries',
    'grapes',
    'stone fruits',
    'dried fruits',
  ]),
  category('Vegetables', 'groceries', [
    'tomatoes',
    'potatoes',
    'onions',
    'carrots',
    'cabbage',
    'leafy greens',
    'cucumbers',
    'peppers',
    'mushrooms',
  ]),
  category('Meat & Fish', 'groceries', [
    'beef',
    'chicken',
    'pork',
    'fish',
    'seafood',
    'sausages',
    'deli',
  ]),
  category('Pantry', 'groceries', [
    'rice',
    'pasta',
    'grains',
    'cereals',
    'flour',
    'sugar',
    'oil',
    'spices',
    'sauces',
    'honey & jam',
    'canned goods',
  ]),
  category('Ready Meals', 'groceries', [
    'salads',
    'hot meals',
    'sushi',
    'sandwiches',
  ]),
  category('Beverages', 'groceries', [
    'water',
    'soft drinks',
    'juice',
    'coffee',
    'tea',
    'beer',
    'wine',
    'spirits',
  ]),
  category('Snacks & Sweets', 'groceries', [
    'chips',
    'cookies',
    'chocolate',
    'candy',
    'nuts',
    'cakes',
  ]),
  category('Frozen', 'groceries', [
    'frozen meals',
    'dumplings',
    'ice cream',
    'frozen vegetables',
    'frozen fish',
  ]),
  category('Eating Out', 'eating_out', [
    'restaurant',
    'cafe',
    'fast food',
    'delivery',
    'coffee to go',
  ]),
  // Home & personal care
  category('Personal Hygiene', 'household_chemicals', [
    'shampoo',
    'shower gel',
    'soap',
    'toothpaste',
    'toothbrushes',
    'deodorant',
    'shaving',
    'feminine hygiene',
    'cotton pads',
    'wet wipes',
  ]),
  category('Cosmetics & Skin Care', 'household_chemicals', [
    'face care',
    'body care',
    'hair care',
    'makeup',
    'sun care',
    'perfume',
  ]),
  category('Household Chemicals', 'household_chemicals', [
    'dish soap',
    'dishwasher tablets',
    'laundry detergent',
    'fabric softener',
    'stain remover',
    'surface cleaner',
    'toilet cleaner',
    'bleach',
    'air freshener',
  ]),
  category('Household & Domestic Goods', 'household_chemicals', [
    'paper towels',
    'toilet paper',
    'napkins',
    'trash bags',
    'sponges & cloths',
    'foil & cling film',
    'light bulbs',
    'batteries',
    'cleaning tools',
  ]),
  category('Shopping Bags', 'home', [
    'plastic bag',
    'paper bag',
    'reusable bag',
  ]),
  category('Home & Kitchen', 'home', [
    'cookware',
    'tableware',
    'kitchen utensils',
    'storage containers',
    'towels',
    'bedding',
    'decor',
    'small appliances',
  ]),
  category('Health & Pharmacy', 'health', [
    'medicine',
    'vitamins',
    'first aid',
    'medical devices',
  ]),
  category('Cat Supplies', 'pets', [
    'dry food',
    'wet food',
    'treats',
    'litter',
    'toys',
    'accessories',
    'flea & worm treatment',
    'vet care',
  ]),
  // Shopping
  category('Clothing & Shoes', 'clothing_leisure', [
    'tops',
    'bottoms',
    'dresses',
    'outerwear',
    'underwear & socks',
    'sleepwear',
    'shoes',
    'accessories',
    'kids clothing',
  ]),
  category('Sports & Outdoor', 'clothing_leisure', [
    'sportswear',
    'sports shoes',
    'fitness equipment',
    'cycling',
    'swimming',
    'camping & hiking',
    'team sports',
    'sports nutrition',
  ]),
  category('Electronics', 'electronics', [
    'cables & chargers',
    'headphones',
    'phone accessories',
    'small devices',
  ]),
  category('Stationery & Office', 'other', [
    'paper',
    'pens & pencils',
    'notebooks',
    'printing',
    'gift wrap',
  ]),
  category('Gifts & Flowers', 'other', [
    'flowers',
    'gifts',
    'greeting cards',
    'party supplies',
  ]),
];
