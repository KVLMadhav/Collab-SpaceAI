package com.collabspace.support;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Day 7 fault injection: a TCP proxy between the application and PostgreSQL or Redis.
 *
 * <ul>
 *   <li>{@link #cut()} drops every open connection and refuses new ones (the dependency "goes away", like a crashed
 *       server or a network partition that resets connections);</li>
 *   <li>{@link #restore()} listens again on the same port, so the application's pool and client reconnect by
 *       themselves, as they would after a real outage.</li>
 * </ul>
 */
public final class FaultProxy implements AutoCloseable {
  private final String targetHost;
  private final int targetPort;
  private final int port;
  private final Set<Socket> open = ConcurrentHashMap.newKeySet();
  private volatile ServerSocket server;
  private volatile boolean closed;

  public FaultProxy(String targetHost, int targetPort) throws IOException {
    this.targetHost = targetHost;
    this.targetPort = targetPort;
    ServerSocket s = bind(0);
    this.port = s.getLocalPort();
    listen(s);
  }

  public int port() {
    return port;
  }

  /** Close every connection and stop accepting: clients see resets, then "connection refused". */
  public synchronized void cut() throws IOException {
    ServerSocket s = server;
    server = null;
    if (s != null) s.close();
    for (Socket c : open) quietClose(c);
    open.clear();
  }

  /** Accept connections again on the same port. */
  public synchronized void restore() throws IOException {
    if (server == null && !closed) listen(bind(port));
  }

  @Override
  public synchronized void close() throws IOException {
    closed = true;
    cut();
  }

  private static ServerSocket bind(int port) throws IOException {
    ServerSocket s = new ServerSocket();
    s.setReuseAddress(true);
    s.bind(new InetSocketAddress(InetAddress.getLoopbackAddress(), port));
    return s;
  }

  private void listen(ServerSocket s) {
    server = s;
    Thread t = new Thread(() -> {
      while (!s.isClosed()) {
        try {
          Socket client = s.accept();
          Socket upstream;
          try {
            upstream = new Socket(targetHost, targetPort);
          } catch (IOException e) {
            quietClose(client);
            continue;
          }
          open.add(client);
          open.add(upstream);
          pump(client, upstream);
          pump(upstream, client);
        } catch (IOException e) {
          return; // the server socket was closed by cut()
        }
      }
    }, "fault-proxy-accept-" + port);
    t.setDaemon(true);
    t.start();
  }

  private void pump(Socket from, Socket to) {
    Thread t = new Thread(() -> {
      byte[] buf = new byte[16 * 1024];
      try (InputStream in = from.getInputStream(); OutputStream out = to.getOutputStream()) {
        int n;
        while ((n = in.read(buf)) >= 0) {
          out.write(buf, 0, n);
          out.flush();
        }
      } catch (IOException ignored) {
        // either side closed
      } finally {
        quietClose(from);
        quietClose(to);
        open.remove(from);
        open.remove(to);
      }
    }, "fault-proxy-pump-" + port);
    t.setDaemon(true);
    t.start();
  }

  private static void quietClose(Socket s) {
    try {
      s.close();
    } catch (IOException ignored) {
      // already closed
    }
  }
}
