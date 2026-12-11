package com.collabspace.identity;

import java.util.Map;

import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.CookieValue;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import com.collabspace.common.ApiException;
import com.collabspace.common.AppProperties;
import com.collabspace.common.Check;
import com.collabspace.common.RequestIds;
import com.collabspace.ratelimit.RateLimiter;
import com.fasterxml.jackson.databind.JsonNode;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;

/** Port of identity/routes.ts. Same paths, bodies, cookies and status codes. */
@RestController
@RequestMapping("/api/v1/auth")
public class AuthController {
  private final IdentityService identity;
  private final Cookies cookies;
  private final RateLimiter limiter;
  private final AppProperties props;

  public AuthController(IdentityService identity, Cookies cookies, RateLimiter limiter, AppProperties props) {
    this.identity = identity;
    this.cookies = cookies;
    this.limiter = limiter;
    this.props = props;
  }

  static RequestMeta meta(HttpServletRequest req) {
    return new RequestMeta(RequestIds.of(req), req.getRemoteAddr(), req.getHeader("user-agent"));
  }

  /** Two Redis-backed limits: per client IP, and per target email (slows guessing one account). */
  private void enforceAuthRateLimit(String kind, String ip, String email) {
    int max = props.loginRateLimitMax();
    int win = props.loginRateLimitWindowSeconds();
    RateLimiter.Result byIp = limiter.hit("rl:" + kind + ":ip:" + ip, max * 3, win);
    RateLimiter.Result byEmail = limiter.hit("rl:" + kind + ":email:" + email, max, win);
    if (!byIp.allowed() || !byEmail.allowed()) {
      throw new ApiException(429, "RATE_LIMITED", "Too many attempts. Try again later.",
          Map.of("retryAfterSeconds", Math.max(byIp.retryAfterSeconds(), byEmail.retryAfterSeconds())));
    }
  }

  @PostMapping("/signup")
  public ResponseEntity<?> signup(@RequestBody(required = false) JsonNode raw, HttpServletRequest req, HttpServletResponse res) {
    Check c = new Check();
    JsonNode body = c.object(raw);
    String email = c.email(body, "email");
    String password = c.string(body, "password", 12, 256, false, true);
    String displayName = c.string(body, "displayName", 1, 100, true, true);
    c.done();
    enforceAuthRateLimit("signup", req.getRemoteAddr(), email);
    IdentityService.IssuedSession s = identity.signup(email, password, displayName, meta(req));
    cookies.setSession(res, s);
    return ResponseEntity.status(201).body(Map.of("user", s.user()));
  }

  @PostMapping("/login")
  public Map<String, Object> login(@RequestBody(required = false) JsonNode raw, HttpServletRequest req, HttpServletResponse res) {
    Check c = new Check();
    JsonNode body = c.object(raw);
    String email = c.email(body, "email");
    String password = c.string(body, "password", 1, 256, false, true);
    c.done();
    enforceAuthRateLimit("login", req.getRemoteAddr(), email);
    IdentityService.IssuedSession s = identity.login(email, password, meta(req));
    cookies.setSession(res, s);
    return Map.of("user", s.user());
  }

  @PostMapping("/refresh")
  public Map<String, Object> refresh(@CookieValue(name = Cookies.REFRESH, required = false) String token, HttpServletRequest req,
                                     HttpServletResponse res) {
    if (token == null || token.isEmpty()) throw ApiException.unauthenticated();
    try {
      IdentityService.IssuedSession s = identity.refresh(token, meta(req));
      cookies.setSession(res, s);
      return Map.of("user", s.user());
    } catch (ApiException e) {
      cookies.clear(res);
      throw e;
    }
  }

  @PostMapping("/logout")
  public ResponseEntity<Void> logout(Auth auth, HttpServletResponse res) {
    Actor actor = auth.actor();
    identity.logout(actor);
    cookies.clear(res);
    return ResponseEntity.noContent().build();
  }

  @GetMapping("/me")
  public Map<String, Object> me(Auth auth) {
    Actor actor = auth.actor();
    IdentityService.UserDto user = identity.getUser(actor.userId());
    if (user == null) throw ApiException.unauthenticated();
    return Map.of("user", user);
  }
}
