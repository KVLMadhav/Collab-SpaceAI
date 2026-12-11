package com.collabspace.support;

import org.testcontainers.containers.GenericContainer;
import org.testcontainers.containers.PostgreSQLContainer;
import org.testcontainers.utility.DockerImageName;

/**
 * Real PostgreSQL 16 and Redis 7 for every integration test, started once per JVM (Testcontainers
 * singleton pattern; Ryuk removes them when the JVM exits). Same major versions as docker-compose.yml.
 *
 * Without Docker, set CSA_TEST_JDBC_URL (+ CSA_TEST_DB_USER / CSA_TEST_DB_PASSWORD) and
 * CSA_TEST_REDIS_URL to point the suite at already-running servers instead.
 */
public final class Containers {
  public static final String JDBC_URL;
  public static final String DB_USER;
  public static final String DB_PASSWORD;
  public static final String REDIS_URL;

  static {
    String externalJdbc = System.getenv("CSA_TEST_JDBC_URL");
    if (externalJdbc != null && !externalJdbc.isBlank()) {
      JDBC_URL = externalJdbc;
      DB_USER = System.getenv().getOrDefault("CSA_TEST_DB_USER", "collab");
      DB_PASSWORD = System.getenv().getOrDefault("CSA_TEST_DB_PASSWORD", "collab_local_dev");
      REDIS_URL = System.getenv().getOrDefault("CSA_TEST_REDIS_URL", "redis://localhost:6379/15");
    } else {
      @SuppressWarnings("resource")
      PostgreSQLContainer<?> pg = new PostgreSQLContainer<>(DockerImageName.parse("postgres:16-alpine"))
          .withDatabaseName("collab_space_test").withUsername("collab").withPassword("collab_local_dev");
      @SuppressWarnings("resource")
      GenericContainer<?> redis = new GenericContainer<>(DockerImageName.parse("redis:7-alpine")).withExposedPorts(6379);
      pg.start();
      redis.start();
      JDBC_URL = pg.getJdbcUrl();
      DB_USER = pg.getUsername();
      DB_PASSWORD = pg.getPassword();
      REDIS_URL = "redis://" + redis.getHost() + ":" + redis.getMappedPort(6379);
    }
  }

  private Containers() {}
}
