package com.collabspace.ai;

import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.bind.DefaultValue;

/**
 * Day 5 assistant settings. The
 * defaults never call a paid service: fake chat and embedding providers, and real calls switched off.
 */
@ConfigurationProperties(prefix = "csa.ai")
public record AiProperties(
    @DefaultValue("true") boolean enabled,
    /** fake | anthropic */
    @DefaultValue("fake") String chatProvider,
    @DefaultValue("claude-opus-5-5") String chatModel,
    @DefaultValue("4000") int maxOutputTokens,
    /** Cost kill switch: a real provider is refused unless this is true. */
    @DefaultValue("false") boolean realCallsEnabled,
    @DefaultValue("200") int dailyRealCallLimit,
    @DefaultValue("20000") long timeoutMs,
    @DefaultValue("20") int rateLimitPerMinute,
    /** fake | ollama (local model, no key) | http (hosted, needs a key) */
    @DefaultValue("fake") String embeddingProvider,
    @DefaultValue("") String embeddingUrl,
    @DefaultValue("voyage-3.5-lite") String embeddingModel,
    @DefaultValue("") String embeddingApiKey,
    @DefaultValue("256") int embeddingDim,
    @DefaultValue("true") boolean indexerEnabled,
    @DefaultValue("2000") long indexerPollMs,
    @DefaultValue("") String anthropicApiKey) {

  public AiProperties {
    if (!chatProvider.equals("fake") && !chatProvider.equals("anthropic")) throw new IllegalStateException("AI_CHAT_PROVIDER must be fake or anthropic");
    if (!embeddingProvider.equals("fake") && !embeddingProvider.equals("http") && !embeddingProvider.equals("ollama"))
      throw new IllegalStateException("AI_EMBEDDING_PROVIDER must be fake, ollama or http");
    if (maxOutputTokens < 256 || maxOutputTokens > 16_000) throw new IllegalStateException("AI_MAX_OUTPUT_TOKENS must be 256..16000");
    if (dailyRealCallLimit < 0) throw new IllegalStateException("AI_DAILY_REAL_CALL_LIMIT must be >= 0");
    if (timeoutMs < 100 || timeoutMs > 120_000) throw new IllegalStateException("AI_TIMEOUT_MS must be 100..120000");
    if (rateLimitPerMinute < 1) throw new IllegalStateException("AI_RATE_LIMIT_PER_MINUTE must be >= 1");
    if (embeddingDim < 8 || embeddingDim > 4096) throw new IllegalStateException("AI_EMBEDDING_DIM must be 8..4096");
    if (indexerPollMs < 50) throw new IllegalStateException("AI_INDEXER_POLL_MS must be >= 50");
    if (chatProvider.equals("anthropic") && anthropicApiKey.isBlank()) throw new IllegalStateException("ANTHROPIC_API_KEY is required when AI_CHAT_PROVIDER=anthropic");
    if (embeddingProvider.equals("http") && (embeddingUrl.isBlank() || embeddingApiKey.isBlank()))
      throw new IllegalStateException("AI_EMBEDDING_URL and AI_EMBEDDING_API_KEY are required when AI_EMBEDDING_PROVIDER=http");
    if (embeddingProvider.equals("ollama") && embeddingUrl.isBlank())
      throw new IllegalStateException("AI_EMBEDDING_URL is required when AI_EMBEDDING_PROVIDER=ollama, e.g. http://localhost:11434");
  }

  @Override
  public String toString() {
    // Never print the keys.
    return "AiProperties[enabled=" + enabled + ", chatProvider=" + chatProvider + ", embeddingProvider=" + embeddingProvider + "]";
  }
}
