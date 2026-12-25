package com.collabspace.common;

import java.io.IOException;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.DataAccessResourceFailureException;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.web.HttpMediaTypeNotSupportedException;
import org.springframework.web.HttpRequestMethodNotSupportedException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;
import org.springframework.web.servlet.NoHandlerFoundException;
import org.springframework.web.servlet.resource.NoResourceFoundException;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;

/** Structured JSON errors. Unknown errors never leak internals to the client. */
@RestControllerAdvice
public class GlobalExceptionHandler {
  private static final Logger log = LoggerFactory.getLogger(GlobalExceptionHandler.class);

  private final ErrorWriter writer;

  public GlobalExceptionHandler(ErrorWriter writer) {
    this.writer = writer;
  }

  /**
   * Written straight to the response instead of through content negotiation, so a client that only
   * accepts text/event-stream (or anything else) still gets the JSON error body.
   */
  private void send(HttpServletRequest req, HttpServletResponse res, ApiException e) throws IOException {
    writer.write(req, res, e);
  }

  @ExceptionHandler(ApiException.class)
  void api(HttpServletRequest req, HttpServletResponse res, ApiException e) throws IOException {
    send(req, res, e);
  }

  @ExceptionHandler(HttpMessageNotReadableException.class)
  void unreadable(HttpServletRequest req, HttpServletResponse res, HttpMessageNotReadableException e) throws IOException {
    for (Throwable t = e; t != null; t = t.getCause()) {
      if (t instanceof LimitedBodyRequest.BodyTooLargeException) {
        send(req, res, EdgeFilter.tooLarge());
        return;
      }
    }
    send(req, res, new ApiException(400, "INVALID_JSON", "Body is not valid JSON"));
  }

  @ExceptionHandler(HttpMediaTypeNotSupportedException.class)
  void mediaType(HttpServletRequest req, HttpServletResponse res) throws IOException {
    send(req, res, new ApiException(415, "UNSUPPORTED_MEDIA_TYPE", "Unsupported Media Type"));
  }

  @ExceptionHandler({NoHandlerFoundException.class, NoResourceFoundException.class, HttpRequestMethodNotSupportedException.class})
  void noRoute(HttpServletRequest req, HttpServletResponse res) throws IOException {
    send(req, res, new ApiException(404, "NOT_FOUND", "Route not found"));
  }

  /**
   * Day 7: PostgreSQL or Redis unreachable (connection refused, pool timeout). The request itself was fine, so 503 and a
   * short log line instead of a 500 with a stack trace per request during an outage. Readiness names the dependency.
   */
  @ExceptionHandler({DataAccessResourceFailureException.class, org.springframework.transaction.CannotCreateTransactionException.class})
  void dependencyDown(HttpServletRequest req, HttpServletResponse res, Exception e) throws IOException {
    log.warn("dependency unavailable requestId={} err={}", RequestIds.of(req), e.getClass().getSimpleName());
    send(req, res, new ApiException(503, "SERVICE_UNAVAILABLE", "A required service is unavailable, retry shortly"));
  }

  /** The browser closed a notification stream while the server was writing to it. Nobody is left to answer, and nothing is wrong. */
  @ExceptionHandler(org.springframework.web.context.request.async.AsyncRequestNotUsableException.class)
  void clientGone(HttpServletRequest req) {
    log.debug("client went away requestId={}", RequestIds.of(req));
  }

  @ExceptionHandler(Exception.class)
  void unknown(HttpServletRequest req, HttpServletResponse res, Exception e) throws IOException {
    log.error("unhandled error requestId={}", RequestIds.of(req), e);
    send(req, res, new ApiException(500, "INTERNAL_ERROR", "Something went wrong"));
  }
}
