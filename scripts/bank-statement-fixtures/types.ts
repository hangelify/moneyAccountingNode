/** One text run of a statement page, in PDF points (origin bottom-left). */
export interface FixtureItem {
  /** Text as the PDF holds it. */
  s: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Index into `StatementFixture.fonts`. */
  f: number;
}

export interface FixturePage {
  width: number;
  height: number;
  items: FixtureItem[];
}

export interface FixtureFont {
  bold: boolean;
}

export interface StatementFixture {
  source: { bank: 'maib'; format: 'pdf'; period: string };
  fonts: FixtureFont[];
  pages: FixturePage[];
}
