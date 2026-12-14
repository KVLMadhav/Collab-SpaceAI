package com.collabspace.ai;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Optional real provider: any HTTP endpoint with the common {@code POST {input: string[], model}} →
 * {@code {data: [{embedding: number[]}]}} shape (Voyage AI uses it). Configured only through
 * environment variables; tests exercise it against a local stub server, never a live service.
 */
public final class HttpEmbeddingProvider implements EmbeddingProvider {
  private final String url;
  private final String apiKey;
  private final String modelName;
  private final int dim;
  private final long timeoutMs;
  private final ObjectMapper json;
  private final HttpClient http;

  public HttpEmbeddingProvider(String url, String apiKey, String modelName, int dim, long timeoutMs, ObjectMapper json) {
    this.url = url;
    this.apiKey = apiKey;
    this.modelName = modelName;
    this.dim = dim;
    this.timeoutMs = timeoutMs;
    this.json = json;
    this.http = HttpClient.newBuilder().connectTimeout(Duration.ofMillis(timeoutMs)).build();
  }

  @Override public String model() { return "http:" + modelName + ":" + dim; }
  @Override public int dim() { return dim; }
  @Override public String kind() { return "real"; }

  @Override
  public List<float[]> embed(List<String> texts) {
    if (texts.isEmpty()) return List.of();
    HttpResponse<String> res;
    try {
      Map<String, Object> body = new LinkedHashMap<>();
      body.put("input", texts);
      body.put("model", modelName);
      HttpRequest req = HttpRequest.newBuilder(URI.create(url))
          .timeout(Duration.ofMillis(timeoutMs))
          .header("content-type", "application/json")
          .header("authorization", "Bearer " + apiKey)
          .POST(HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body)))
          .build();
      res = http.send(req, HttpResponse.BodyHandlers.ofString());
    } catch (HttpTimeoutException e) {
      throw AiErrors.timeout();
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw AiErrors.cancelled();
    } catch (IOException | IllegalArgumentException e) {
      throw AiErrors.provider("embedding request failed");
    }
    if (res.statusCode() == 429) throw AiErrors.busy();
    if (res.statusCode() < 200 || res.statusCode() > 299) throw AiErrors.provider("embedding endpoint returned " + res.statusCode());
    JsonNode data;
    try {
      data = json.readTree(res.body()).path("data");
    } catch (IOException e) {
      data = null;
    }
    if (data == null || !data.isArray() || data.size() != texts.size()) throw AiErrors.badOutput("embedding response has the wrong shape or dimension");
    List<float[]> out = new ArrayList<>();
    for (JsonNode d : data) {
      JsonNode e = d.path("embedding");
      if (!e.isArray() || e.size() != dim) throw AiErrors.badOutput("embedding response has the wrong shape or dimension");
      double[] v = new double[dim];
      for (int i = 0; i < dim; i++) {
        JsonNode x = e.get(i);
        if (!x.isNumber() || !Double.isFinite(x.asDouble())) throw AiErrors.badOutput("embedding response has the wrong shape or dimension");
        v[i] = x.asDouble();
      }
      out.add(EmbeddingProvider.normalize(v));
    }
    return out;
  }
}
