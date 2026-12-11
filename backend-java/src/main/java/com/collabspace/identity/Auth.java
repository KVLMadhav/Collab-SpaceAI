package com.collabspace.identity;

import java.util.function.Supplier;

/**
 * Lazily resolved caller. Controllers call {@link #actor()} AFTER request validation, matching the
 * Fastify lifecycle of the TypeScript API (schema validation runs before the requireAuth
 * preHandler, so a malformed request gets 400 even without a session).
 */
public final class Auth {
  private final Supplier<Actor> resolve;
  private Actor actor;

  Auth(Supplier<Actor> resolve) {
    this.resolve = resolve;
  }

  public Actor actor() {
    if (actor == null) actor = resolve.get();
    return actor;
  }
}
