package com.collabspace.identity;

import org.springframework.core.MethodParameter;
import org.springframework.stereotype.Component;
import org.springframework.web.bind.support.WebDataBinderFactory;
import org.springframework.web.context.request.NativeWebRequest;
import org.springframework.web.method.support.HandlerMethodArgumentResolver;
import org.springframework.web.method.support.ModelAndViewContainer;
import org.springframework.web.util.WebUtils;

import com.collabspace.common.ApiException;
import com.collabspace.common.RequestIds;

import jakarta.servlet.http.Cookie;
import jakarta.servlet.http.HttpServletRequest;

/**
 * Port of auth-plugin.ts `requireAuth`. Any controller that calls {@link Auth#actor()} requires
 * a valid access cookie AND a live, unrevoked session row; otherwise 401 UNAUTHENTICATED.
 */
@Component
public class ActorResolver implements HandlerMethodArgumentResolver {
  private final TokenService tokens;
  private final IdentityService identity;

  public ActorResolver(TokenService tokens, IdentityService identity) {
    this.tokens = tokens;
    this.identity = identity;
  }

  @Override
  public boolean supportsParameter(MethodParameter p) {
    return p.getParameterType() == Auth.class;
  }

  @Override
  public Auth resolveArgument(MethodParameter p, ModelAndViewContainer m, NativeWebRequest web, WebDataBinderFactory f) {
    HttpServletRequest req = web.getNativeRequest(HttpServletRequest.class);
    return new Auth(() -> resolve(req));
  }

  /** The actor of a request, or 401 UNAUTHENTICATED. Also used before a WebSocket upgrade. */
  public Actor resolve(HttpServletRequest req) {
    Cookie c = WebUtils.getCookie(req, Cookies.ACCESS);
    if (c == null || c.getValue().isEmpty()) throw ApiException.unauthenticated();
    TokenService.AccessClaims claims = tokens.verifyAccess(c.getValue());
    if (claims == null || !identity.isSessionActive(claims.sessionId(), claims.userId())) throw ApiException.unauthenticated();
    return new Actor(claims.userId(), claims.sessionId(), RequestIds.of(req), req.getRemoteAddr());
  }
}
