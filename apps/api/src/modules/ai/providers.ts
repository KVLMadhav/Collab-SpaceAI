import type { Config } from '../../config.ts';
import { AnthropicChatProvider, FakeChatProvider, type ChatProvider } from './chat.ts';
import { FakeEmbeddingProvider, HttpEmbeddingProvider, type EmbeddingProvider } from './embeddings.ts';

export interface AiProviders {
  embedder: EmbeddingProvider;
  chat: ChatProvider;
}

/**
 * Build providers from configuration. The fake providers are the default, so a fresh checkout,
 * the test suite and CI never call a paid service. A real chat provider is only constructed when
 * AI_CHAT_PROVIDER=anthropic; it is still refused at call time unless AI_REAL_CALLS_ENABLED=true.
 */
export function buildAiProviders(c: Config): AiProviders {
  const embedder =
    c.AI_EMBEDDING_PROVIDER === 'http'
      ? new HttpEmbeddingProvider(c.AI_EMBEDDING_URL!, c.AI_EMBEDDING_API_KEY!, c.AI_EMBEDDING_MODEL, c.AI_EMBEDDING_DIM, c.AI_TIMEOUT_MS)
      : new FakeEmbeddingProvider(c.AI_EMBEDDING_DIM);
  const chat =
    c.AI_CHAT_PROVIDER === 'anthropic'
      ? new AnthropicChatProvider(c.ANTHROPIC_API_KEY!, c.AI_CHAT_MODEL, c.AI_MAX_OUTPUT_TOKENS)
      : new FakeChatProvider();
  return { embedder, chat };
}
