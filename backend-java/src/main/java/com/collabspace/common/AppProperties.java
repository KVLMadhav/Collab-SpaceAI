package com.collabspace.common;

import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.validation.annotation.Validated;

import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;

/**
 * Validated at startup, like apps/api/src/config.ts: the process refuses to start with a missing
 * or weak secret instead of failing later.
 */
@Validated
@ConfigurationProperties(prefix = "csa")
public record AppProperties(
    @NotBlank @Size(min = 32, message = "JWT_SECRET must be at least 32 characters") String jwtSecret,
    @Min(60) @Max(3600) int accessTokenTtlSeconds,
    @Min(1) @Max(90) int refreshTokenTtlDays,
    @NotBlank String webOrigin,
    boolean cookieSecure,
    @Min(1) int rateLimitMax,
    @Min(1) int loginRateLimitMax,
    @Min(1) int loginRateLimitWindowSeconds,
    @Min(0) @Max(86_400) int revisionAutosaveIntervalSeconds) {}
