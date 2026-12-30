import { Catch } from '@nestjs/common';
import {
  AiGatewayExhaustedError,
  AiInputInvalidError,
  NoCapableProviderError,
} from '../ai-gateway';
import { AiGatewayErrorFilter, type AiErrorTexts } from '../bill';

/** The errors of the AI for the categories of a statement's shops (HAN-79). */
@Catch(AiGatewayExhaustedError, NoCapableProviderError, AiInputInvalidError)
export class ShopCategorizeErrorFilter extends AiGatewayErrorFilter {
  protected override readonly texts: AiErrorTexts = {
    notAvailable: 'AI categories are not available',
    invalidInput: 'Invalid input for AI categories',
    rejected: 'The AI refused to suggest categories for these shops',
  };
}
