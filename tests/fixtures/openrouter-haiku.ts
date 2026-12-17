import type { DiscoveredModel } from '../../packages/core/src/model-policy';

/** Pricing dimensions from the public OpenRouter model listing. */
export const haiku = {
  id: 'anthropic/claude-haiku-5.5',
  name: 'Claude Haiku 5.5',
  tools: true,
  text: true,
  context_tokens: 1000000,
  output_tokens: 128000,
  pricing: {
    prompt: '0.0000001',
    completion: '0.0000005',
    web_search: '0.01',
    input_cache_read: '0.00000001',
    input_cache_write: '0.000000125',
    input_cache_write_1h: '0.0000002',
    overrides: [
      {
        min_prompt_tokens: 100000,
        prompt: '0.0000005',
        completion: '0.0000025',
        input_cache_read: '0.00000005',
        input_cache_write: '0.000000625',
        input_cache_write_1h: '0.000001',
      },
    ],
  },
} satisfies DiscoveredModel;
