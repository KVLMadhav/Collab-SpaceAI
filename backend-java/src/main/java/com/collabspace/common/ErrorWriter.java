package com.collabspace.common;

import java.io.IOException;
import java.util.LinkedHashMap;
import java.util.Map;

import org.springframework.stereotype.Component;

import com.fasterxml.jackson.databind.ObjectMapper;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;

/** Writes the one error shape every endpoint uses: {"error":{code,message,requestId,details?}}. */
@Component
public class ErrorWriter {
  private final ObjectMapper mapper;

  public ErrorWriter(ObjectMapper mapper) {
    this.mapper = mapper;
  }

  public static Map<String, Object> body(String code, String message, String requestId, Object details) {
    Map<String, Object> error = new LinkedHashMap<>();
    error.put("code", code);
    error.put("message", message);
    error.put("requestId", requestId);
    if (details != null) error.put("details", details);
    return Map.of("error", error);
  }

  public void write(HttpServletRequest req, HttpServletResponse res, ApiException e) throws IOException {
    res.setStatus(e.status());
    res.setContentType("application/json; charset=utf-8");
    retryAfter(res, e);
    mapper.writeValue(res.getOutputStream(), body(e.code(), e.getMessage(), RequestIds.of(req), e.details()));
  }

  static void retryAfter(HttpServletResponse res, ApiException e) {
    if (e.status() == 429 && e.details() instanceof Map<?, ?> m && m.get("retryAfterSeconds") instanceof Number n && n.longValue() > 0) {
      res.setHeader("retry-after", String.valueOf(n.longValue()));
    }
  }
}
