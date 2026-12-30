import { z } from 'zod';

export const PRIVATE_LIMITS = { runtimeBytes: 128 * 1024, artBytes: 4 * 1024 * 1024 } as const;
export const REQUEST_TIMEOUT_MS = 25_000;
export const PROVIDER_CONTEXT = { hardMax: 131_072, safetyReserve: 2_048 } as const;

const modelConfigSchema = z.strictObject({
  dialogueModel: z.string().min(1).max(120),
  stateModel: z.string().min(1).max(120),
  workersAiDialogueModel: z.string().min(1).max(120),
  workersAiStateModel: z.string().min(1).max(120),
  temperature: z.number().min(0).max(2),
  topP: z.number().min(0).max(1),
  dialogueTokens: z.number().int().min(1).max(4096),
  dialogueDescriptionsTokens: z.number().int().min(1).max(4096),
  stateTokens: z.number().int().min(1).max(4096),
  reasoningEffort: z.enum(['none', 'low', 'medium', 'high']).optional(),
});

export type ModelConfig = z.infer<typeof modelConfigSchema>;

/** Declarative check so model-specific reasoning flags are never sent to unsupported models. */
export function supportsReasoningEffort(model: string): boolean {
  return /^(?:qwen\/qwen3|openai\/gpt-oss)/i.test(model);
}

export function modelConfig(env: Record<string, string | undefined> = {}): ModelConfig {
  const dialogueModel = env.MIKIRU_DIALOGUE_MODEL || 'qwen/qwen3.8-27b';
  const stateModel = env.MIKIRU_STATE_MODEL || dialogueModel;
  const workersAiDialogueModel = env.MIKIRU_WORKERS_AI_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
  const workersAiStateModel = env.MIKIRU_WORKERS_AI_STATE_MODEL || workersAiDialogueModel;
  const dialogueTokens = Number(env.MIKIRU_DIALOGUE_TOKENS ?? 1536);
  const dialogueDescriptionsTokens = Number(
    env.MIKIRU_DIALOGUE_DESCRIPTIONS_TOKENS ?? Math.min(4096, Math.max(dialogueTokens, 2048)),
  );
  const reasoningEffort = env.MIKIRU_REASONING_EFFORT as ModelConfig['reasoningEffort'];
  return modelConfigSchema.parse({
    dialogueModel,
    stateModel,
    workersAiDialogueModel,
    workersAiStateModel,
    temperature: Number(env.MIKIRU_TEMPERATURE ?? 0.7),
    topP: Number(env.MIKIRU_TOP_P ?? 0.8),
    dialogueTokens,
    dialogueDescriptionsTokens,
    stateTokens: Number(env.MIKIRU_STATE_TOKENS ?? 2048),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  });
}
