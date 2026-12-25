package com.collabspace.ai;

import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.event.EventListener;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;

import com.collabspace.observability.Metrics;
import com.fasterxml.jackson.databind.ObjectMapper;

import jakarta.annotation.PreDestroy;

/**
 * Builds the Day 5 providers from configuration. The
 * fake providers are the default, so a fresh checkout, the test suite and CI never call a paid
 * service. The real chat provider is only built when csa.ai.chat-provider=anthropic, and the service
 * still refuses it at call time unless csa.ai.real-calls-enabled=true.
 */
@Configuration
public class AiConfig {
  private final AiProperties props;
  private AiIndexer indexer;

  public AiConfig(AiProperties props) {
    this.props = props;
  }

  @Bean
  public EmbeddingProvider aiEmbeddingProvider(ObjectMapper mapper) {
    return switch (props.embeddingProvider()) {
      case "http" -> new HttpEmbeddingProvider(props.embeddingUrl(), props.embeddingApiKey(), props.embeddingModel(), props.embeddingDim(),
          props.timeoutMs(), mapper);
      case "ollama" -> new OllamaEmbeddingProvider(props.embeddingUrl(), props.embeddingModel(), props.embeddingDim(), props.timeoutMs(),
          mapper);
      default -> new FakeEmbeddingProvider(props.embeddingDim());
    };
  }

  @Bean
  public ChatProvider aiChatProvider(ObjectMapper mapper) {
    return props.chatProvider().equals("anthropic")
        ? new AnthropicChatProvider(props.anthropicApiKey(), props.chatModel(), props.maxOutputTokens(), (int) props.timeoutMs(), mapper)
        : new FakeChatProvider();
  }

  @Bean
  public AiIndexer aiIndexer(JdbcTemplate db, PlatformTransactionManager txm, EmbeddingProvider embedder, ObjectMapper mapper,
                             Metrics metrics) {
    indexer = new AiIndexer(db, txm, embedder, mapper, 20);
    indexer.onResult(metrics::indexRun);
    return indexer;
  }

  /** The background indexer runs in the API process when enabled. */
  @EventListener(ApplicationReadyEvent.class)
  public void startIndexer() {
    if (props.indexerEnabled() && indexer != null) indexer.start(props.indexerPollMs());
  }

  @PreDestroy
  public void stopIndexer() {
    if (indexer != null) indexer.stop();
  }
}
