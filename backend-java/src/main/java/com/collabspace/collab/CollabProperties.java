package com.collabspace.collab;

import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.bind.DefaultValue;

/** Real-time collaboration limits and timings (same names and defaults as the TypeScript API's COLLAB_* settings). */
@ConfigurationProperties(prefix = "csa.collab")
public record CollabProperties(
    @DefaultValue("2000") int maxConnections,
    @DefaultValue("20") int maxConnectionsPerUser,
    @DefaultValue("100") int maxConnectionsPerRoom,
    @DefaultValue("1000") long snapshotDebounceMs,
    @DefaultValue("5000") long snapshotMaxWaitMs,
    @DefaultValue("30000") long roomIdleMs,
    @DefaultValue("200") int compactAfterUpdates,
    @DefaultValue("30000") long authRecheckMs,
    @DefaultValue("15000") long heartbeatMs,
    @DefaultValue("100") long persistDelayMs) {}
