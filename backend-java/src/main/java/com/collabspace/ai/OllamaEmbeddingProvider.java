package com.collabspace.ai;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

/**
 * Real embeddings from a model that runs locally in Ollama ({@code POST /api/embed}): no key, no cost,
 * and workspace text never leaves the machine. nomic-embed-text was trained with a different prefix for
 * queries and for stored text, so both are added here; without them its ranking gets worse.
 */
public final class OllamaEmbeddingProvider implements EmbeddingProvider {
  /** Chunks per request, so one large sheet does not become one very slow call. */
  private static final int BATCH = 32;

  /**
   * nomic-embed-text scores unrelated English texts around 0.5, so the default of 0.2 would keep everything.
   * In a small pilot (16 questions, 8 off-topic ones) the right source scored 0.575 or more and off-topic
   * questions at most 0.550. The gap is narrow: measure again before trusting it on other data.
   */
  private static final double NOMIC_MIN_SIMILARITY = 0.55;

  private final URI url;
  private final String modelName;
  private final int dim;
  private final long timeoutMs;
  private final ObjectMapper json;
  private final HttpClient http;
  private final boolean nomic;

  public OllamaEmbeddingProvider(String baseUrl, String modelName, int dim, long timeoutMs, ObjectMapper json) {
    this.url = URI.create(baseUrl.replaceAll("/+$", "") + "/api/embed");
    this.modelName = modelName;
    this.dim = dim;
    this.timeoutMs = timeoutMs;
    this.json = json;
    this.nomic = modelName.startsWith("nomic-embed-text");
    this.http = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).connectTimeout(Duration.ofMillis(timeoutMs)).build();
  }

  @Override public String model() { return "ollama:" + modelName + ":" + dim; }
  @Override public int dim() { return dim; }
  @Override public String kind() { return "real"; }

  @Override
  public double minSimilarity() {
    return nomic ? NOMIC_MIN_SIMILARITY : EmbeddingProvider.super.minSimilarity();
  }

  @Override
  public List<float[]> embed(List<String> texts) {
    List<float[]> out = new ArrayList<>(texts.size());
    for (int i = 0; i < texts.size(); i += BATCH) {
      out.addAll(call(texts.subList(i, Math.min(texts.size(), i + BATCH)).stream().map(t -> nomic ? "search_document: " + t : t).toList()));
    }
    return out;
  }

  @Override
  public float[] embedQuery(String query) {
    return call(List.of(nomic ? "search_query: " + query : query)).get(0);
  }

  private List<float[]> call(List<String> input) {
    HttpResponse<String> res;
    try {
      HttpRequest req = HttpRequest.newBuilder(url)
          .timeout(Duration.ofMillis(timeoutMs))
          .header("content-type", "application/json")
          .POST(HttpRequest.BodyPublishers.ofString(json.writeValueAsString(Map.of("model", modelName, "input", input))))
          .build();
      res = http.send(req, HttpResponse.BodyHandlers.ofString());
    } catch (HttpTimeoutException e) {
      throw AiErrors.timeout();
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw AiErrors.cancelled();
    } catch (IOException e) {
      throw AiErrors.provider("embedding request failed");
    }
    // 404 = the model was not pulled.
    if (res.statusCode() != 200) throw AiErrors.provider("embedding endpoint returned " + res.statusCode());
    JsonNode rows;
    try {
      rows = json.readTree(res.body()).path("embeddings");
    } catch (IOException e) {
      throw wrongShape();
    }
    if (!rows.isArray() || rows.size() != input.size()) throw wrongShape();
    List<float[]> out = new ArrayList<>(rows.size());
    for (JsonNode row : rows) {
      if (!row.isArray() || row.size() != dim) throw wrongShape();
      double[] v = new double[dim];
      for (int i = 0; i < dim; i++) {
        if (!row.get(i).isNumber()) throw wrongShape();
        v[i] = row.get(i).asDouble();
      }
      out.add(EmbeddingProvider.normalize(v));
    }
    return out;
  }

  private static RuntimeException wrongShape() {
    return AiErrors.badOutput("embedding response has the wrong shape or dimension");
  }
}
