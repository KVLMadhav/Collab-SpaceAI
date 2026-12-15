package com.collabspace.support;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpHeaders;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;

/** Minimal browser-like HTTP client: keeps the session cookies the API sets, sends JSON. */
public final class Api {
  public static final ObjectMapper MAPPER = new ObjectMapper();
  private static final HttpClient HTTP = HttpClient.newHttpClient();

  private final String base;
  public final Map<String, String> cookies = new LinkedHashMap<>();
  public final Map<String, String> extraHeaders = new LinkedHashMap<>();
  public String email;
  public String userId;

  public Api(String base) {
    this.base = base;
  }

  public record Res(int status, JsonNode body, HttpHeaders headers, String raw) {
    public String code() {
      return body == null ? null : body.at("/error/code").asText(null);
    }

    public List<String> setCookies() {
      return headers.allValues("set-cookie");
    }

    @Override
    public String toString() {
      return status + " " + raw;
    }
  }

  public static ObjectNode json(Object... kv) {
    ObjectNode o = MAPPER.createObjectNode();
    for (int i = 0; i < kv.length; i += 2) o.set((String) kv[i], MAPPER.valueToTree(kv[i + 1]));
    return o;
  }

  public Res get(String path) { return send("GET", path, null); }
  public Res post(String path, Object body) { return send("POST", path, body); }
  public Res post(String path) { return send("POST", path, null); }
  public Res put(String path, Object body) { return send("PUT", path, body); }
  public Res patch(String path, Object body) { return send("PATCH", path, body); }
  public Res delete(String path) { return send("DELETE", path, null); }

  public Res sendRaw(String method, String path, String contentType, String body) {
    HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(base + path));
    if (contentType != null) b.header("content-type", contentType);
    return exchange(b, method, body == null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(body));
  }

  public Res send(String method, String path, Object body) {
    try {
      HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(base + path));
      HttpRequest.BodyPublisher pub = HttpRequest.BodyPublishers.noBody();
      if (body != null) {
        b.header("content-type", "application/json");
        pub = HttpRequest.BodyPublishers.ofByteArray(body instanceof String s ? s.getBytes() : MAPPER.writeValueAsBytes(body));
      }
      return exchange(b, method, pub);
    } catch (java.io.IOException e) {
      throw new RuntimeException(e);
    }
  }

  private Res exchange(HttpRequest.Builder b, String method, HttpRequest.BodyPublisher pub) {
    try {
      if (!cookies.isEmpty()) {
        b.header("cookie", String.join("; ", cookies.entrySet().stream().map(e -> e.getKey() + "=" + e.getValue()).toList()));
      }
      extraHeaders.forEach(b::header);
      HttpResponse<String> r = HTTP.send(b.method(method, pub).build(), HttpResponse.BodyHandlers.ofString());
      for (String sc : r.headers().allValues("set-cookie")) {
        String pair = sc.split(";", 2)[0];
        String name = pair.substring(0, pair.indexOf('='));
        String value = pair.substring(pair.indexOf('=') + 1);
        if (value.isEmpty() || sc.contains("Max-Age=0")) cookies.remove(name);
        else cookies.put(name, value);
      }
      JsonNode node = r.body().isEmpty() ? null : MAPPER.readTree(r.body());
      return new Res(r.statusCode(), node, r.headers(), r.body());
    } catch (java.io.IOException | InterruptedException e) {
      throw new RuntimeException(e);
    }
  }
}
