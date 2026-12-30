import { ZodType } from 'zod';
import { Capability } from './capability';
import { LlmRequest } from './llm-request';
import { ProviderName } from './llm-provider';

export type TaskRequest = Omit<LlmRequest, 'jsonSchema' | 'modelOverride'> & {
  /**
   * What `ai_requests.prompt` stores instead of `messages` (for example a
   * prompt with a bulky block replaced by a hash). Never sent to a provider.
   */
  logMessages?: { role: string; text: string }[];
};

/** A task's validated output plus the id of its `ai_requests` audit row. */
export interface AiTaskResult<Out> {
  data: Out;
  requestId: string;
}

export abstract class AiTask<In, Out> {
  abstract readonly name: string;
  abstract readonly requiredCapabilities: ReadonlySet<Capability>;
  abstract readonly inputSchema: ZodType<In>;
  abstract readonly outputSchema: ZodType<Out>;
  readonly modelOverrides?: Partial<Record<ProviderName, string>>;
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
  /**
   * The audit of a failed attempt keeps neither the model's raw answer nor the
   * text of the error, which may quote it or the prompt: only the error's
   * code, class and HTTP status.
   */
  readonly keepsAnswersPrivate?: boolean;

  abstract buildRequest(input: In): Promise<TaskRequest>;
}
