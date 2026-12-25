package com.collabspace.ai;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;

/** What the real providers send and how they treat answers, checked against a local stub. No paid call. */
class RealProviderStubTest {
  private static final ObjectMapper JSON = new ObjectMapper();

  private HttpServer server;
  private String url;
  private volatile int status = 200;
  private volatile String reply = "";
  private final List<JsonNode> bodies = new CopyOnWriteArrayList<>();
  private final List<String> paths = new CopyOnWriteArrayList<>();

  @BeforeEach
  void start() throws Exception {
    server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext("/", ex -> {
      JsonNode body = JSON.readTree(ex.getRequestBody());
      bodies.add(body);
      paths.add(ex.getRequestURI().getPath());
      byte[] out = (reply.isEmpty() ? embeddings(body.path("input").size(), 4) : reply).getBytes(StandardCharsets.UTF_8);
      ex.getResponseHeaders().add("content-type", "application/json");
      ex.sendResponseHeaders(status, out.length);
      ex.getResponseBody().write(out);
      ex.close();
    });
    server.start();
    url = "http://127.0.0.1:" + server.getAddress().getPort();
  }

  @AfterEach
  void stop() {
    server.stop(0);
  }

  private static String embeddings(int rows, int dim) {
    List<List<Integer>> all = new ArrayList<>();
    for (int i = 0; i < rows; i++) {
      List<Integer> v = new ArrayList<>();
      for (int d = 0; d < dim; d++) v.add(d == i % dim ? 3 : 0);
      all.add(v);
    }
    return JSON.valueToTree(java.util.Map.of("embeddings", all)).toString();
  }

  private OllamaEmbeddingProvider ollama() {
    return new OllamaEmbeddingProvider(url + "/", "nomic-embed-text", 4, 2000, JSON);
  }

  @Test
  void ollamaUsesTheDocumentAndQueryPrefixesAndUnitVectors() {
    float[] doc = ollama().embed(List.of("hello")).get(0);
    ollama().embedQuery("who?");
    assertThat(paths).containsOnly("/api/embed");
    assertThat(bodies.get(0).path("model").asText()).isEqualTo("nomic-embed-text");
    assertThat(bodies.get(0).path("input").get(0).asText()).isEqualTo("search_document: hello");
    assertThat(bodies.get(1).path("input").get(0).asText()).isEqualTo("search_query: who?");
    assertThat(doc).containsExactly(1f, 0f, 0f, 0f);
    assertThat(ollama().model()).isEqualTo("ollama:nomic-embed-text:4");
  }

  @Test
  void ollamaSplitsLargeInputsAndKeepsTheOrder() {
    List<String> texts = new ArrayList<>();
    for (int i = 0; i < 70; i++) texts.add("t" + i);
    assertThat(ollama().embed(texts)).hasSize(70);
    assertThat(bodies.stream().map(b -> b.path("input").size()).toList()).containsExactly(32, 32, 6);
    assertThat(bodies.get(2).path("input").get(5).asText()).isEqualTo("search_document: t69");
  }

  @Test
  void ollamaRejectsAWrongDimensionAndAMissingModel() {
    reply = embeddings(1, 3);
    assertThatThrownBy(() -> ollama().embedQuery("x")).hasMessageContaining("AI");
    status = 404;
    assertThatThrownBy(() -> ollama().embedQuery("x")).hasMessageContaining("AI");
  }

  private static String message(String stopReason) {
    return """
        {"id":"msg_1","type":"message","role":"assistant","model":"claude-opus-5-5","content":[{"type":"text","text":"{\\"claims\\":[]}"}],
         "stop_reason":"%s","stop_sequence":null,"usage":{"input_tokens":120,"output_tokens":30}}""".formatted(stopReason);
  }

  private AnthropicChatProvider claude() {
    return new AnthropicChatProvider("stub-key", "claude-opus-5-5", 2000, 5000, JSON, url);
  }

  private static ChatProvider.GenerateRequest question() {
    return new ChatProvider.GenerateRequest(ChatProvider.Task.ANSWER, "When?",
        List.of(new ChatProvider.Evidence("S1", "Plan", "note_section", "Date", "In March.", "2026-01-01")), List.of(), "2026-12-01");
  }

  @Test
  void claudeRequestAsksForTheSchemaAndCountsTokens() {
    reply = message("end_turn");
    AnthropicChatProvider p = claude();
    assertThat(p.generate(question(), ChatProvider.Signal.NEVER)).isEqualTo("{\"claims\":[]}");
    JsonNode sent = bodies.get(0);
    assertThat(paths.get(0)).isEqualTo("/v1/messages");
    assertThat(sent.path("model").asText()).isEqualTo("claude-opus-5-5");
    assertThat(sent.path("max_tokens").asInt()).isEqualTo(2000);
    assertThat(sent.at("/output_config/format/type").asText()).isEqualTo("json_schema");
    assertThat(sent.has("temperature")).isFalse();
    assertThat(p.usage()).isEqualTo(new AnthropicChatProvider.Usage(1, 120, 30));
  }

  @Test
  void onlyACompleteAnswerIsUsed() {
    for (String stop : List.of("max_tokens", "refusal", "schema_enforcement_failed", "some_future_reason")) {
      reply = message(stop);
      assertThatThrownBy(() -> claude().generate(question(), ChatProvider.Signal.NEVER)).as(stop)
          .isInstanceOf(com.collabspace.common.ApiException.class);
    }
  }
}
