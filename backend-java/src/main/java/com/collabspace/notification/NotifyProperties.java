package com.collabspace.notification;

import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.bind.DefaultValue;

/** Day 4 notification settings (same names and defaults as the TypeScript API's OUTBOX_* and NOTIFY_STREAM_* settings). */
@ConfigurationProperties(prefix = "csa.notify")
public record NotifyProperties(
    @DefaultValue("true") boolean outboxWorkerEnabled,
    @DefaultValue("1000") long outboxPollMs,
    @DefaultValue("30000") long outboxLeaseMs,
    @DefaultValue("1000") long outboxBackoffBaseMs,
    @DefaultValue("300000") long outboxBackoffMaxMs,
    @DefaultValue("25000") long streamHeartbeatMs,
    @DefaultValue("15000") long streamRecheckMs,
    @DefaultValue("10") int streamMaxPerUser) {}
