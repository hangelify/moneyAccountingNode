/** Who chose the category a market remembers (HAN-73). */
export enum MarketCategorySource {
  /** The user, on a bill or in an import. */
  USER = 'user',
  /** The AI, accepted with an import; never replaces a user's choice. */
  AI = 'ai',
}
