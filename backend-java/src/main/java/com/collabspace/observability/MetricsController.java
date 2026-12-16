package com.collabspace.observability;

import java.net.InetAddress;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpHeaders;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

import com.collabspace.common.ApiException;

import io.micrometer.prometheusmetrics.PrometheusMeterRegistry;
import jakarta.servlet.http.HttpServletRequest;

/**
 * Day 7: Prometheus scrape endpoint. Metrics reveal the shape of the traffic, so:
 * <ul>
 *   <li>with {@code METRICS_TOKEN} set, a scrape must send {@code Authorization: Bearer <token>} (compared in constant time);</li>
 *   <li>without a token, only a client on the same machine (loopback address) gets an answer: local development,
 *       tests, a sidecar;</li>
 *   <li>nginx proxies only {@code /api/}, so browsers never reach it through the web origin.</li>
 * </ul>
 * Anyone else gets the same 404 as an unknown route: the endpoint does not admit it exists. It is exempt from the
 * rate limiter, so it keeps answering while Redis is down (when it matters most).
 */
@RestController
public class MetricsController {
  private final PrometheusMeterRegistry registry;
  private final byte[] expected;

  public MetricsController(PrometheusMeterRegistry registry, @Value("${csa.metrics-token:}") String token) {
    this.registry = registry;
    this.expected = token == null || token.isBlank() ? null : ("Bearer " + token).getBytes(StandardCharsets.UTF_8);
  }

  @GetMapping("/metrics")
  public ResponseEntity<String> scrape(HttpServletRequest req) {
    if (!allowed(req)) throw new ApiException(404, "NOT_FOUND", "Route not found");
    return ResponseEntity.ok()
        .header(HttpHeaders.CONTENT_TYPE, "text/plain; version=0.0.4; charset=utf-8")
        .header(HttpHeaders.CACHE_CONTROL, "no-store")
        .body(registry.scrape());
  }

  private boolean allowed(HttpServletRequest req) {
    if (expected != null) {
      String got = req.getHeader(HttpHeaders.AUTHORIZATION);
      return got != null && MessageDigest.isEqual(got.getBytes(StandardCharsets.UTF_8), expected);
    }
    try {
      return InetAddress.getByName(req.getRemoteAddr()).isLoopbackAddress();
    } catch (UnknownHostException e) {
      return false;
    }
  }
}
