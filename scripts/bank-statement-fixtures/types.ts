import type {
  PdfText,
  PdfTextItem,
  PdfTextPage,
} from '../../src/common/utils/pdf-text';

export type FixtureItem = PdfTextItem;
export type FixturePage = PdfTextPage;

export interface StatementFixture extends PdfText {
  source: { bank: 'maib'; format: 'pdf'; period: string };
}
