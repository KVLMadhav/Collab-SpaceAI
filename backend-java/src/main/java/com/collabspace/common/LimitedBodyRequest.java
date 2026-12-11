package com.collabspace.common;

import java.io.IOException;

import jakarta.servlet.ReadListener;
import jakarta.servlet.ServletInputStream;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletRequestWrapper;

/** Enforces the body limit for chunked requests too (no Content-Length to check up front). */
class LimitedBodyRequest extends HttpServletRequestWrapper {
  private final long limit;
  private ServletInputStream stream;

  LimitedBodyRequest(HttpServletRequest req, long limit) {
    super(req);
    this.limit = limit;
  }

  static final class BodyTooLargeException extends IOException {
    BodyTooLargeException() {
      super("Request body is too large");
    }
  }

  @Override
  public ServletInputStream getInputStream() throws IOException {
    if (stream != null) return stream;
    ServletInputStream in = super.getInputStream();
    stream = new ServletInputStream() {
      private long read;

      private void count(long n) throws IOException {
        if (n > 0 && (read += n) > limit) throw new BodyTooLargeException();
      }

      @Override
      public int read() throws IOException {
        int b = in.read();
        if (b >= 0) count(1);
        return b;
      }

      @Override
      public int read(byte[] buf, int off, int len) throws IOException {
        int n = in.read(buf, off, len);
        count(n);
        return n;
      }

      @Override
      public boolean isFinished() { return in.isFinished(); }

      @Override
      public boolean isReady() { return in.isReady(); }

      @Override
      public void setReadListener(ReadListener l) { in.setReadListener(l); }
    };
    return stream;
  }
}
