package com.collabspace.common;

/** An error that is safe to show to the client. Anything else becomes a generic 500. */
public class ApiException extends RuntimeException {
  private final int status;
  private final String code;
  private final transient Object details;

  public ApiException(int status, String code, String message, Object details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }

  public ApiException(int status, String code, String message) {
    this(status, code, message, null);
  }

  public int status() { return status; }
  public String code() { return code; }
  public Object details() { return details; }

  // One stable message for every authentication failure, so callers cannot tell
  // "no token" from "expired" from "revoked".
  public static ApiException unauthenticated() {
    return new ApiException(401, "UNAUTHENTICATED", "Authentication required");
  }
  public static ApiException invalidCredentials() {
    return new ApiException(401, "INVALID_CREDENTIALS", "Invalid email or password");
  }
  public static ApiException forbidden() {
    return forbidden("You do not have permission to do this");
  }
  public static ApiException forbidden(String message) {
    return new ApiException(403, "FORBIDDEN", message);
  }
  public static ApiException notFound(String what) {
    return new ApiException(404, "NOT_FOUND", what + " not found");
  }
  public static ApiException conflict(String code, String message) {
    return new ApiException(409, code, message);
  }
  public static ApiException conflict(String code, String message, Object details) {
    return new ApiException(409, code, message, details);
  }
  public static ApiException badRequest(String code, String message, Object details) {
    return new ApiException(400, code, message, details);
  }
  public static ApiException payloadTooLarge(String code, String message, Object details) {
    return new ApiException(413, code, message, details);
  }
}
