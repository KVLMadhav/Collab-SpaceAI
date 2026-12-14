package com.collabspace.ai;

import com.collabspace.common.ApiException;
import java.util.Map;

/** Stable error codes for the AI boundary. Messages never contain workspace content or credentials. */
public final class AiErrors {
  private AiErrors() {}

  public static ApiException disabled() {
    return new ApiException(503, "AI_DISABLED", "The AI assistant is turned off on this server");
  }

  public static ApiException realCallsDisabled() {
    return new ApiException(503, "AI_DISABLED", "Calls to the external AI model are turned off (cost control)");
  }

  public static ApiException budget() {
    return new ApiException(503, "AI_BUDGET_EXHAUSTED", "The daily AI call budget is used up. Try again tomorrow.");
  }

  public static ApiException rateLimited(long retryAfterSeconds) {
    return new ApiException(429, "AI_RATE_LIMITED", "Too many assistant requests. Wait a moment and try again.",
        Map.of("retryAfterSeconds", retryAfterSeconds));
  }

  public static ApiException timeout() {
    return new ApiException(504, "AI_TIMEOUT", "The AI model did not answer in time");
  }

  public static ApiException cancelled() {
    return new ApiException(499, "AI_CANCELLED", "The request was cancelled");
  }

  public static ApiException busy() {
    return new ApiException(503, "AI_PROVIDER_BUSY", "The AI provider is rate limiting requests. Try again shortly.",
        Map.of("retryAfterSeconds", 30));
  }

  public static ApiException provider(String why) {
    return new ApiException(502, "AI_PROVIDER_ERROR", "The AI provider failed (" + why + ")");
  }

  public static ApiException badOutput(String why) {
    return new ApiException(502, "AI_BAD_OUTPUT", "The AI model returned output that failed validation (" + why + ")");
  }
}
