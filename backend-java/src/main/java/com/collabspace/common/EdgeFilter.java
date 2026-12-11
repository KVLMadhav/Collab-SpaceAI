package com.collabspace.common;

import java.io.IOException;
import java.util.Map;
import java.util.Set;

import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import com.collabspace.ratelimit.RateLimiter;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;

/**
 * Everything the Fastify app does in onRequest/onSend hooks, in the same order:
 * correlation ID, security headers (helmet defaults without CSP), the general per-IP Redis rate
 * limit (health checks exempt), the cross-origin check for unsafe methods, and the body size limit.
 */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE)
public class EdgeFilter extends OncePerRequestFilter {
  private static final Set<String> UNSAFE = Set.of("POST", "PUT", "PATCH", "DELETE");
  static final long BODY_LIMIT = 1_000_000;
  /** Sheet content saves may be larger; the service then answers CONTENT_TOO_LARGE above 512 KiB. */
  static final long CONTENT_BODY_LIMIT = 2_000_000;

  private final RateLimiter limiter;
  private final AppProperties props;
  private final ErrorWriter errors;

  public EdgeFilter(RateLimiter limiter, AppProperties props, ErrorWriter errors) {
    this.limiter = limiter;
    this.props = props;
    this.errors = errors;
  }

  @Override
  protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res, FilterChain chain)
      throws ServletException, IOException {
    String requestId = RequestIds.assign(req);
    res.setHeader("x-request-id", requestId);
    securityHeaders(res);
    String path = req.getRequestURI();
    try {
      if (!path.startsWith("/health/")) {
        RateLimiter.Result r = limiter.hit("rl:global:" + req.getRemoteAddr(), props.rateLimitMax(), 60);
        res.setHeader("x-ratelimit-limit", String.valueOf(props.rateLimitMax()));
        res.setHeader("x-ratelimit-remaining", String.valueOf(Math.max(0, props.rateLimitMax() - r.count())));
        res.setHeader("x-ratelimit-reset", String.valueOf(r.retryAfterSeconds()));
        if (!r.allowed()) {
          throw new ApiException(429, "RATE_LIMITED", "Rate limit exceeded, retry in " + r.retryAfterSeconds() + " seconds",
              Map.of("retryAfterSeconds", r.retryAfterSeconds()));
        }
      }
      String origin = req.getHeader("origin");
      if (UNSAFE.contains(req.getMethod()) && origin != null && !origin.equals(props.webOrigin())) {
        throw ApiException.forbidden("Cross-origin request rejected");
      }
      long limit = path.endsWith("/content") && "PUT".equals(req.getMethod()) ? CONTENT_BODY_LIMIT : BODY_LIMIT;
      if (req.getContentLengthLong() > limit) throw tooLarge();
      chain.doFilter(new LimitedBodyRequest(req, limit), res);
    } catch (ApiException e) {
      if (!res.isCommitted()) errors.write(req, res, e);
    } catch (org.springframework.dao.DataAccessException e) {
      // Fail closed, like the TypeScript limiter (skipOnError: false): no Redis, no requests.
      logger.error("rate limiter unavailable", e);
      if (!res.isCommitted()) errors.write(req, res, new ApiException(500, "INTERNAL_ERROR", "Something went wrong"));
    }
  }

  static ApiException tooLarge() {
    return new ApiException(413, "BODY_TOO_LARGE", "Request body is too large");
  }

  private static void securityHeaders(HttpServletResponse res) {
    for (Map.Entry<String, String> h : Map.ofEntries(
        Map.entry("Cross-Origin-Opener-Policy", "same-origin"),
        Map.entry("Cross-Origin-Resource-Policy", "same-origin"),
        Map.entry("Origin-Agent-Cluster", "?1"),
        Map.entry("Referrer-Policy", "no-referrer"),
        Map.entry("Strict-Transport-Security", "max-age=31536000; includeSubDomains"),
        Map.entry("X-Content-Type-Options", "nosniff"),
        Map.entry("X-DNS-Prefetch-Control", "off"),
        Map.entry("X-Download-Options", "noopen"),
        Map.entry("X-Frame-Options", "SAMEORIGIN"),
        Map.entry("X-Permitted-Cross-Domain-Policies", "none"),
        Map.entry("X-XSS-Protection", "0")).entrySet()) {
      res.setHeader(h.getKey(), h.getValue());
    }
  }
}
