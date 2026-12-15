package com.collabspace.common;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.SmartLifecycle;
import org.springframework.stereotype.Component;

import com.collabspace.collab.CollabHub;
import com.collabspace.notification.NotificationStreams;

/**
 * Day 6: the first thing that happens on SIGTERM. Spring stops lifecycle beans from the highest phase down, and
 * this one has the highest phase, so it runs while the web server is still up: before Spring's graceful
 * shutdown (which waits for in-flight requests) and before the server closes its connections.
 *
 * <ul>
 *   <li>Collaboration sockets get a proper close (1001, "going away") instead of a dropped connection (1006),
 *       and every live room is written to the database.</li>
 *   <li>Notification streams (long-lived requests) are ended, so graceful shutdown does not wait for them
 *       until the grace period runs out and the container is killed.</li>
 * </ul>
 * The same steps also run from each component's {@code @PreDestroy}; they are safe to repeat.
 */
@Component
public class ShutdownDrain implements SmartLifecycle {
  private static final Logger log = LoggerFactory.getLogger(ShutdownDrain.class);

  private final CollabHub collab;
  private final NotificationStreams streams;
  private volatile boolean running;

  public ShutdownDrain(CollabHub collab, NotificationStreams streams) {
    this.collab = collab;
    this.streams = streams;
  }

  @Override
  public void start() {
    running = true;
  }

  @Override
  public void stop() {
    long started = System.nanoTime();
    try {
      streams.drain();
      collab.drain();
    } finally {
      running = false;
    }
    log.info("shutdown: live connections closed and documents saved in {} ms", (System.nanoTime() - started) / 1_000_000);
  }

  @Override
  public boolean isRunning() {
    return running;
  }

  @Override
  public int getPhase() {
    return Integer.MAX_VALUE;
  }
}
