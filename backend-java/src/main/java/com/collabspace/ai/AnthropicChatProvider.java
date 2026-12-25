package com.collabspace.ai;

import java.time.Duration;
import java.util.Map;
import java.util.concurrent.atomic.AtomicLong;
import java.util.stream.Collectors;

import com.anthropic.client.AnthropicClient;
import com.anthropic.client.okhttp.AnthropicOkHttpClient;
import com.anthropic.core.JsonValue;
import com.anthropic.errors.AnthropicIoException;
import com.anthropic.errors.AnthropicServiceException;
import com.anthropic.errors.RateLimitException;
import com.anthropic.models.beta.AnthropicBeta;
import com.anthropic.models.beta.messages.BetaJsonOutputFormat;
import com.anthropic.models.beta.messages.BetaMessage;
import com.anthropic.models.beta.messages.BetaOutputConfig;
import com.anthropic.models.beta.messages.BetaStopReason;
import com.anthropic.models.beta.messages.MessageCreateParams;
import com.fasterxml.jackson.databind.ObjectMapper;

/**
 * Claude via Anthropic's official Java SDK, with structured output (JSON schema) and server-side
 * refusal fallbacks. Only built when csa.ai.chat-provider=anthropic, and still refused at call time
 * unless csa.ai.real-calls-enabled=true. Tests check
 * the request and the stop reasons against a local stub; only `pnpm eval:ai:real` calls the live API.
 */
public class AnthropicChatProvider implements ChatProvider {
  private final AnthropicClient client;
  private final String model;
  private final long maxOutputTokens;
  private final ObjectMapper om;
  private final AtomicLong calls = new AtomicLong();
  private final AtomicLong inputTokens = new AtomicLong();
  private final AtomicLong outputTokens = new AtomicLong();

  /** Billed usage since this provider was created (output includes thinking tokens). */
  public record Usage(long calls, long inputTokens, long outputTokens) {}

  public AnthropicChatProvider(String apiKey, String model, int maxOutputTokens, int timeoutMs, ObjectMapper om) {
    this(apiKey, model, maxOutputTokens, timeoutMs, om, null);
  }

  /** baseUrl is null in production; tests point it at a local stub server. */
  AnthropicChatProvider(String apiKey, String model, int maxOutputTokens, int timeoutMs, ObjectMapper om, String baseUrl) {
    this.model = model;
    this.maxOutputTokens = maxOutputTokens;
    this.om = om;
    // The SDK's own retries are off: our time limit and rate limits decide, and a retry costs money.
    AnthropicOkHttpClient.Builder b = AnthropicOkHttpClient.builder().apiKey(apiKey).maxRetries(0).timeout(Duration.ofMillis(timeoutMs));
    if (baseUrl != null) b.baseUrl(baseUrl);
    this.client = b.build();
  }

  public Usage usage() {
    return new Usage(calls.get(), inputTokens.get(), outputTokens.get());
  }

  @Override
  public String id() {
    return "anthropic:" + model;
  }

  @Override
  public String kind() {
    return "real";
  }

  @Override
  public String generate(GenerateRequest req, Signal signal) {
    @SuppressWarnings("unchecked")
    Map<String, Object> schema = om.convertValue(Prompts.outputSchema(req.task(), om), Map.class);
    BetaJsonOutputFormat.Schema.Builder sb = BetaJsonOutputFormat.Schema.builder();
    schema.forEach((k, v) -> sb.putAdditionalProperty(k, JsonValue.from(v)));
    MessageCreateParams params = MessageCreateParams.builder()
        .model(model)
        .maxTokens(maxOutputTokens)
        .addBeta(AnthropicBeta.SERVER_SIDE_FALLBACK_2026_07_01)
        .fallbacksDefault()
        .outputConfig(BetaOutputConfig.builder()
            .effort(BetaOutputConfig.Effort.LOW)
            .format(BetaJsonOutputFormat.builder().type(JsonValue.from("json_schema")).schema(sb.build()).build())
            .build())
        .system(Prompts.SYSTEM_PROMPT)
        .addUserMessage(Prompts.buildUserPrompt(req))
        .build();
    BetaMessage msg;
    try {
      msg = client.beta().messages().create(params);
    } catch (RateLimitException e) {
      throw AiErrors.busy();
    } catch (AnthropicServiceException e) {
      throw AiErrors.provider("status " + e.statusCode());
    } catch (AnthropicIoException e) {
      if (signal.aborted()) throw e;
      throw hasTimeoutCause(e) ? AiErrors.timeout() : AiErrors.provider("connection failed");
    }
    calls.incrementAndGet();
    inputTokens.addAndGet(msg.usage().inputTokens());
    outputTokens.addAndGet(msg.usage().outputTokens());
    BetaStopReason stop = msg.stopReason().orElse(null);
    if (BetaStopReason.REFUSAL.equals(stop)) throw AiErrors.provider("the model declined");
    if (BetaStopReason.MAX_TOKENS.equals(stop)) throw AiErrors.badOutput("output was cut off");
    // Newer models can stop because the output never matched the schema: nothing in it may be used.
    if (stop == null || !"end_turn".equals(stop.toString())) throw AiErrors.badOutput("unexpected stop reason");
    return msg.content().stream()
        .flatMap(b -> b.text().stream())
        .map(t -> t.text())
        .collect(Collectors.joining(""));
  }

  private static boolean hasTimeoutCause(Throwable e) {
    for (Throwable t = e; t != null; t = t.getCause()) {
      if (t instanceof java.net.SocketTimeoutException || t instanceof java.io.InterruptedIOException) return true;
    }
    return false;
  }
}
