package com.collabspace.observability;

import java.io.IOException;

import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;
import org.springframework.web.servlet.HandlerMapping;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;

/**
 * Day 7: counts and times every HTTP request by method, route TEMPLATE and status class. Runs before
 * {@link com.collabspace.common.EdgeFilter}, so requests refused there (rate limit, origin, body size) are counted too.
 *
 * <p>The route is the pattern Spring matched ({@code /api/v1/workspaces/{workspaceId}/sheets}), never the raw path:
 * a request that matched no route is {@code unmatched}, so guessed URLs cannot create new time series. A streaming
 * response (notification stream) is counted when the stream starts; its duration is the setup only.
 */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE)
public class HttpMetricsFilter extends OncePerRequestFilter {
  private final Metrics metrics;

  public HttpMetricsFilter(Metrics metrics) {
    this.metrics = metrics;
  }

  @Override
  protected boolean shouldNotFilter(HttpServletRequest request) {
    return "/metrics".equals(request.getRequestURI());
  }

  @Override
  protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res, FilterChain chain) throws ServletException, IOException {
    long started = System.nanoTime();
    try {
      chain.doFilter(req, res);
    } finally {
      Object pattern = req.getAttribute(HandlerMapping.BEST_MATCHING_PATTERN_ATTRIBUTE);
      String route = pattern == null ? "unmatched" : pattern.toString();
      metrics.httpRequest(method(req.getMethod()), route, res.getStatus(), System.nanoTime() - started);
    }
  }

  private static String method(String m) {
    return switch (m) {
      case "GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS" -> m;
      default -> "OTHER";
    };
  }
}
