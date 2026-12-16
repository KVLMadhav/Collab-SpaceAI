package com.collabspace.support;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** A parsed Prometheus text scrape of GET /metrics (Day 7 tests). */
public final class Scrape {
  private static final Pattern LINE = Pattern.compile("^([a-zA-Z_:][a-zA-Z0-9_:]*)(\\{((?:[^\"}]|\"(?:[^\"\\\\]|\\\\.)*\")*)})?\\s+(\\S+)");

  public record Sample(String name, String labels, double value) {}

  public final int status;
  public final String contentType;
  public final String raw;
  public final List<Sample> samples = new ArrayList<>();

  private Scrape(int status, String contentType, String raw) {
    this.status = status;
    this.contentType = contentType;
    this.raw = raw;
    for (String line : raw.split("\n")) {
      if (line.isBlank() || line.startsWith("#")) continue;
      Matcher m = LINE.matcher(line);
      if (!m.find()) continue;
      double v;
      try {
        v = Double.parseDouble(m.group(4));
      } catch (NumberFormatException e) {
        v = Double.NaN;
      }
      samples.add(new Sample(m.group(1), m.group(3) == null ? "" : m.group(3), v));
    }
  }

  public static Scrape get(String base, String authorization) {
    try {
      HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(base + "/metrics")).timeout(Duration.ofSeconds(10));
      if (authorization != null) b.header("authorization", authorization);
      HttpResponse<String> r = HttpClient.newHttpClient().send(b.build(), HttpResponse.BodyHandlers.ofString());
      return new Scrape(r.statusCode(), r.headers().firstValue("content-type").orElse(""), r.body());
    } catch (Exception e) {
      throw new AssertionError("scrape failed", e);
    }
  }

  public static Scrape get(String base) {
    return get(base, null);
  }

  public boolean has(String name) {
    return samples.stream().anyMatch(s -> s.name().equals(name));
  }

  /** Sum of every sample of {@code name} whose label text contains all of {@code labelParts} (like {@code code="X"}). */
  public double sum(String name, String... labelParts) {
    double total = 0;
    boolean any = false;
    for (Sample s : samples) {
      if (!s.name().equals(name)) continue;
      boolean match = true;
      for (String p : labelParts) {
        if (!s.labels().contains(p)) {
          match = false;
          break;
        }
      }
      if (match) {
        total += s.value();
        any = true;
      }
    }
    return any ? total : 0;
  }
}
