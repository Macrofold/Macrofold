import { createHash } from 'node:crypto';
import { z } from 'zod';

export const modelProviders = ['openai', 'anthropic', 'openrouter'] as const;
export type ModelProvider = (typeof modelProviders)[number];
type TokenRates = {
  input_micro_usd_per_million: string;
  output_micro_usd_per_million: string;
};
export type Model = TokenRates & {
  id: string;
  name: string;
  provider: string;
  harnesses: string[];
  /** Published rates bound both tiers. Only complete usage can select the lower one. */
  short_prompt?: TokenRates & { max_tokens: number };
  enabled: boolean;
  simulated?: boolean;
};

// These are retail rules, not account entitlements. Review native compatibility and
// all billable dimensions before extending this list. No environment JSON is needed.
// Sources and the cache policy are documented in features/execution/models.md.
export const modelPolicy: Model[] = [
  {
    id: 'gpt-5.4-mini',
    name: 'GPT-5.4 mini',
    provider: 'openai',
    harnesses: ['codex', 'opencode', 'hermes', 'deepseek', 'pi'],
    input_micro_usd_per_million: '750000',
    output_micro_usd_per_million: '4500000',
    enabled: true,
  },
  {
    id: 'claude-sonnet-4-6',
    name: 'Claude Sonnet 4.6',
    provider: 'anthropic',
    harnesses: ['claude-code', 'opencode'],
    input_micro_usd_per_million: '3000000',
    output_micro_usd_per_million: '15000000',
    enabled: true,
  },
  {
    id: 'claude-haiku-4-5-20251001',
    name: 'Claude Haiku 4.5',
    provider: 'anthropic',
    harnesses: ['claude-code', 'opencode'],
    input_micro_usd_per_million: '1000000',
    output_micro_usd_per_million: '5000000',
    enabled: true,
  },
  {
    id: 'openai/gpt-5.4-mini',
    name: 'GPT-5.4 mini via OpenRouter',
    provider: 'openrouter',
    harnesses: ['opencode', 'hermes', 'deepseek', 'pi'],
    input_micro_usd_per_million: '750000',
    output_micro_usd_per_million: '4500000',
    enabled: true,
  },
];

export const discoveredModelSchema = z.object({
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(200),
  // Only OpenRouter publishes prices in discovery. Other providers use reviewed retail rules.
  pricing: z.record(z.string(), z.unknown()).optional(),
  tools: z.boolean().optional(),
  text: z.boolean().optional(),
  context_tokens: z.number().int().positive().optional(),
  output_tokens: z.number().int().positive().optional(),
});
export const discoveredModelsSchema = z
  .array(discoveredModelSchema)
  .max(10000)
  .refine(
    (models) => new Set(models.map((model) => model.id)).size === models.length,
    'Duplicate model identifiers',
  );
export type DiscoveredModel = z.infer<typeof discoveredModelSchema>;

/** USD/token to micro-USD/million tokens. Never round a fractional price downward. */
export function tokenPrice(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim() !== value || !/^\d{1,6}(?:\.\d{1,18})?$/.test(value)) return;
  const [whole, fraction = ''] = value.split('.');
  const denominator = 10n ** BigInt(fraction.length);
  const numerator = BigInt(whole + fraction) * 1_000_000_000_000n;
  const rate = (numerator + denominator - 1n) / denominator;
  if (rate > 999_999_999_999_999n) return;
  return rate.toString();
}

export const openRouterHaiku = 'anthropic/claude-haiku-5.5';
const promptOverride = z.tuple([z.object({ min_prompt_tokens: z.number().int().positive() }).passthrough()]);

function tokenRates(pricing: Record<string, unknown>, cacheWrites: boolean): TokenRates | undefined {
  const input = tokenPrice(pricing.prompt);
  const output = tokenPrice(pricing.completion);
  if (input === undefined || output === undefined) return;
  if (cacheWrites && (pricing.input_cache_write === undefined || pricing.input_cache_write_1h === undefined))
    return;
  // Reject unaccounted charges. Hosted search, plugins and search options
  // are blocked before dispatch. Reads and writes are subsets of prompt tokens.
  for (const [key, value] of Object.entries(pricing)) {
    if (key === 'prompt' || key === 'completion') continue;
    const price = tokenPrice(value);
    if (price === undefined) return;
    if (key === 'web_search') continue;
    if (key === 'input_cache_read' && BigInt(price) <= BigInt(input)) continue;
    if (
      cacheWrites &&
      (key === 'input_cache_write' || key === 'input_cache_write_1h') &&
      BigInt(price) <= 2n * BigInt(input)
    )
      continue;
    if (price !== '0') return;
  }
  return { input_micro_usd_per_million: input, output_micro_usd_per_million: output };
}

function openRouterRates({ id, pricing }: DiscoveredModel) {
  if (!pricing) return;
  if (id !== openRouterHaiku) return tokenRates(pricing, false);
  // Only this reviewed route has a single long-prompt override and the
  // Anthropic write policy. See docs/features/execution/models.md#prices-and-enablement.
  const { overrides, ...base } = pricing;
  const parsed = promptOverride.safeParse(overrides);
  if (!parsed.success) return;
  const [{ min_prompt_tokens, ...tier }] = parsed.data;
  const short = tokenRates(base, true);
  const long = tokenRates(tier, true);
  if (
    !short ||
    !long ||
    BigInt(short.input_micro_usd_per_million) > BigInt(long.input_micro_usd_per_million) ||
    BigInt(short.output_micro_usd_per_million) > BigInt(long.output_micro_usd_per_million)
  )
    return;
  // OpenRouter applies min_prompt_tokens only when the count strictly exceeds it.
  return { ...long, short_prompt: { ...short, max_tokens: min_prompt_tokens } };
}

export function applyModelPolicy(provider: ModelProvider, discovered?: DiscoveredModel[]): Model[] {
  const reviewed = modelPolicy.filter((model) => model.provider === provider);
  // OpenRouter is one supported chat/tools protocol, not an adapter per model.
  // Discovery may add routes only where capabilities and every charge fit that protocol.
  // Routing aliases choose a different model at runtime and cannot freeze a model rate card.
  // Direct providers still need reviewed prices because discovery has no rate card.
  const rules = provider === 'openrouter' && discovered
    ? discovered.filter((entry) => !entry.id.startsWith('openrouter/')).map((entry): Model => reviewed.find((rule) => rule.id === entry.id) || {
        id: entry.id,
        name: entry.name,
        provider,
        // The native OpenRouter gateway does not meter cache writes.
        harnesses: entry.id === openRouterHaiku ? [] : ['opencode', 'hermes', 'deepseek', 'pi'],
        input_micro_usd_per_million: '0',
        output_micro_usd_per_million: '0',
        enabled: true,
      })
    : reviewed;
  return rules
    .map((rule) => {
      const result = { ...rule, harnesses: [...rule.harnesses] };
      if (!discovered) return { ...result, enabled: result.enabled && provider !== 'openrouter' };
      const available = discovered.find((entry) => entry.id === rule.id);
      result.enabled = rule.enabled && !!available;
      if (available && provider === 'openrouter') {
        const rates = openRouterRates(available);
        // These are the common limits configured by the chat/tools runtimes. Models
        // below that floor need per-model runtime limits before they can be admitted.
        const fitsRuntime = (available.context_tokens || 0) >= 128000 && (available.output_tokens || 0) >= 8192;
        result.enabled &&= !!(available.tools && available.text && fitsRuntime && rates);
        if (result.enabled) Object.assign(result, rates);
      }
      return result;
    });
}

export function rateCardVersion(model: Model) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        model.provider,
        model.id,
        model.input_micro_usd_per_million,
        model.output_micro_usd_per_million,
        ...(model.short_prompt
          ? [
              model.short_prompt.max_tokens,
              model.short_prompt.input_micro_usd_per_million,
              model.short_prompt.output_micro_usd_per_million,
            ]
          : []),
        'cache-read=input;anthropic-cache-write=2x-input',
      ]),
    )
    .digest('hex')
    .slice(0, 20);
}
