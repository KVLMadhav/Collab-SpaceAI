package com.collabspace.identity;

import java.time.Duration;

import org.springframework.http.ResponseCookie;
import org.springframework.stereotype.Component;

import com.collabspace.common.AppProperties;

import jakarta.servlet.http.HttpServletResponse;

/** Same cookie names, paths and flags as identity/routes.ts (HttpOnly, SameSite=Strict, Secure unless local dev). */
@Component
public class Cookies {
  public static final String ACCESS = "csa_access";
  public static final String REFRESH = "csa_refresh";
  static final String ACCESS_PATH = "/api";
  static final String REFRESH_PATH = "/api/v1/auth";

  private final AppProperties props;

  public Cookies(AppProperties props) {
    this.props = props;
  }

  private void set(HttpServletResponse res, String name, String value, String path, Duration maxAge) {
    ResponseCookie c = ResponseCookie.from(name, value).httpOnly(true).secure(props.cookieSecure()).sameSite("Strict").path(path)
        .maxAge(maxAge).build();
    res.addHeader("Set-Cookie", c.toString());
  }

  public void setSession(HttpServletResponse res, IdentityService.IssuedSession s) {
    set(res, ACCESS, s.accessToken(), ACCESS_PATH, Duration.ofSeconds(props.accessTokenTtlSeconds()));
    set(res, REFRESH, s.refreshToken(), REFRESH_PATH, Duration.ofDays(props.refreshTokenTtlDays()));
  }

  public void clear(HttpServletResponse res) {
    set(res, ACCESS, "", ACCESS_PATH, Duration.ZERO);
    set(res, REFRESH, "", REFRESH_PATH, Duration.ZERO);
  }
}
