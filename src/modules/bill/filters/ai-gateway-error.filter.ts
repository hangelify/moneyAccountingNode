import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  AiGatewayExhaustedError,
  AiImageStorageError,
  AiInputInvalidError,
  NoCapableProviderError,
} from '../../ai-gateway';
import type { FailureKind } from '../../ai-gateway';
import { aiErrorBody } from './ai-error-body';

/** Providers are usually back within this time after a 429/5xx/timeout. */
const AI_UNAVAILABLE_RETRY_AFTER_SEC = 30;

type AiGatewayError =
  | AiGatewayExhaustedError
  | NoCapableProviderError
  | AiInputInvalidError
  | AiImageStorageError;

interface Mapped {
  status: HttpStatus;
  message: string;
  requestId: string | null;
  retryAfterSec?: number;
}

/** What the messages say about the task that failed. */
export interface AiErrorTexts {
  /** 503 without a configured provider. */
  notAvailable: string;
  /** 400 */
  invalidInput: string;
  /** 422: every provider refused the request. */
  rejected: string;
}

/** Of the photo of a receipt; the filter of another task overrides `texts`. */
@Catch(
  AiGatewayExhaustedError,
  NoCapableProviderError,
  AiInputInvalidError,
  AiImageStorageError,
)
export class AiGatewayErrorFilter implements ExceptionFilter<AiGatewayError> {
  protected readonly texts: AiErrorTexts = {
    notAvailable: 'Photo recognition is not available',
    invalidInput: 'Invalid input for photo recognition',
    rejected: 'The image was not accepted for recognition; retake the photo',
  };
  private readonly log = new Logger(AiGatewayErrorFilter.name);

  catch(exception: AiGatewayError, host: ArgumentsHost): void {
    // Server-side faults nobody else logs: exhaustion is logged by the
    // gateway, a missing provider is reported at boot.
    if (
      exception instanceof AiInputInvalidError ||
      exception instanceof AiImageStorageError
    ) {
      this.log.error(
        `${exception.message}: ${errorText(exception.cause)}`,
        exception.cause instanceof Error ? (exception.cause.stack ?? '') : '',
      );
    }
    const res = host.switchToHttp().getResponse<Response>();
    const m = map(exception, this.texts);
    if (m.retryAfterSec !== undefined) {
      res.header('Retry-After', String(m.retryAfterSec));
    }
    res.status(m.status).json(aiErrorBody(m.status, m.message, m.requestId));
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function map(e: AiGatewayError, texts: AiErrorTexts): Mapped {
  if (e instanceof NoCapableProviderError) {
    // A configuration gap: retrying soon will not help.
    return {
      status: HttpStatus.SERVICE_UNAVAILABLE,
      message: texts.notAvailable,
      requestId: e.requestId,
    };
  }
  if (e instanceof AiInputInvalidError) {
    return {
      status: HttpStatus.BAD_REQUEST,
      message: texts.invalidInput,
      requestId: null,
    };
  }
  if (e instanceof AiImageStorageError) {
    return {
      status: HttpStatus.SERVICE_UNAVAILABLE,
      message: 'The photo could not be stored, try again later',
      requestId: e.requestId,
      retryAfterSec: AI_UNAVAILABLE_RETRY_AFTER_SEC,
    };
  }
  return mapExhausted(e, texts);
}

function mapExhausted(e: AiGatewayExhaustedError, texts: AiErrorTexts): Mapped {
  const all = (kind: FailureKind) =>
    e.failures.length > 0 && e.failures.every((f) => f === kind);
  if (all('rejected')) {
    return {
      status: HttpStatus.UNPROCESSABLE_ENTITY,
      message: texts.rejected,
      requestId: e.parentId,
    };
  }
  if (all('unavailable')) {
    return {
      status: HttpStatus.SERVICE_UNAVAILABLE,
      message: 'AI providers are unavailable, try again later',
      requestId: e.parentId,
      retryAfterSec: AI_UNAVAILABLE_RETRY_AFTER_SEC,
    };
  }
  return {
    status: HttpStatus.BAD_GATEWAY,
    message: 'AI providers failed',
    requestId: e.parentId,
  };
}
