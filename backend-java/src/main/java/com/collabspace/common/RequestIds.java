package com.collabspace.common;

import java.util.UUID;
import java.util.regex.Pattern;

import jakarta.servlet.http.HttpServletRequest;

/** Correlation IDs: reuse a well-formed incoming X-Request-Id, otherwise mint one. */
public final class RequestIds {
  public static final String ATTR = "csa.requestId";
  private static final Pattern VALID = Pattern.compile("^[A-Za-z0-9._-]{8,64}$");

  private RequestIds() {}

  public static String assign(HttpServletRequest req) {
    String incoming = req.getHeader("x-request-id");
    String id = incoming != null && VALID.matcher(incoming).matches() ? incoming : UUID.randomUUID().toString();
    req.setAttribute(ATTR, id);
    return id;
  }

  public static String of(HttpServletRequest req) {
    Object id = req.getAttribute(ATTR);
    return id instanceof String s ? s : assign(req);
  }
}
