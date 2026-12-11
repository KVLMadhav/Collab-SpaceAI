package com.collabspace.identity;

import java.util.UUID;

/**
 * The authenticated caller, derived ONLY from a verified access token plus a live session row.
 * Nothing in the body, query or headers can choose the user or role.
 */
public record Actor(UUID userId, UUID sessionId, String requestId, String ip) {}
