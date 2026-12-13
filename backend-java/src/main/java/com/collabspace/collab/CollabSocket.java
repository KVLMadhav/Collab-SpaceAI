package com.collabspace.collab;

import com.collabspace.common.AppProperties;
import com.collabspace.common.ApiException;
import com.collabspace.identity.Actor;
import com.collabspace.identity.ActorResolver;
import jakarta.servlet.http.HttpServletRequest;
import java.nio.ByteBuffer;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpStatus;
import org.springframework.http.server.ServerHttpRequest;
import org.springframework.http.server.ServerHttpResponse;
import org.springframework.http.server.ServletServerHttpRequest;
import org.springframework.web.socket.BinaryMessage;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.PongMessage;
import org.springframework.web.socket.WebSocketHandler;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.config.annotation.EnableWebSocket;
import org.springframework.web.socket.config.annotation.WebSocketConfigurer;
import org.springframework.web.socket.config.annotation.WebSocketHandlerRegistry;
import org.springframework.web.socket.handler.BinaryWebSocketHandler;
import org.springframework.web.socket.handler.ConcurrentWebSocketSessionDecorator;
import org.springframework.web.socket.server.HandshakeInterceptor;
import org.springframework.web.socket.server.standard.ServletServerContainerFactoryBean;

/**
 * The real-time room endpoint {@code GET /api/v1/collab/workspaces/{workspaceId}/sheets/{sheetId}?protocol=1}.
 *
 * <p>Before the upgrade: a browser Origin other than the web app's gets 403 (cross-site WebSocket
 * hijacking), and a request without a valid session cookie gets a plain 401 and no socket.
 * Workspace membership and the sheet are checked after the upgrade, with stable close codes.
 */
@Configuration
@EnableWebSocket
public class CollabSocket extends BinaryWebSocketHandler implements WebSocketConfigurer, HandshakeInterceptor {
  private static final Pattern PATH = Pattern.compile(
      "^/api/v1/collab/workspaces/([0-9a-fA-F-]{36})/sheets/([0-9a-fA-F-]{36})/?$");
  private static final String SETUP = "collab.setup";

  private final CollabHub hub;
  private final ActorResolver actors;
  private final AppProperties props;

  public CollabSocket(CollabHub hub, ActorResolver actors, AppProperties props) {
    this.hub = hub;
    this.actors = actors;
    this.props = props;
  }

  @Override
  public void registerWebSocketHandlers(WebSocketHandlerRegistry registry) {
    // Origin is checked in beforeHandshake (absent Origin = not a browser, allowed like the TypeScript API).
    registry.addHandler(this, "/api/v1/collab/workspaces/{workspaceId}/sheets/{sheetId}").addInterceptors(this).setAllowedOriginPatterns("*");
  }

  @Bean
  public ServletServerContainerFactoryBean createWebSocketContainer() {
    ServletServerContainerFactoryBean c = new ServletServerContainerFactoryBean();
    // Bigger frames are refused by the container with close code 1009.
    c.setMaxBinaryMessageBufferSize(Protocol.MAX_MESSAGE_BYTES);
    c.setMaxTextMessageBufferSize(64 * 1024);
    return c;
  }

  @Override
  public boolean beforeHandshake(ServerHttpRequest request, ServerHttpResponse response, WebSocketHandler wsHandler,
                                 Map<String, Object> attributes) {
    String origin = request.getHeaders().getOrigin();
    if (origin != null && !origin.equals(props.webOrigin())) {
      response.setStatusCode(HttpStatus.FORBIDDEN);
      return false;
    }
    Matcher m = PATH.matcher(request.getURI().getPath());
    if (!m.matches()) {
      response.setStatusCode(HttpStatus.BAD_REQUEST);
      return false;
    }
    if (!(request instanceof ServletServerHttpRequest sr)) {
      response.setStatusCode(HttpStatus.BAD_REQUEST);
      return false;
    }
    HttpServletRequest req = sr.getServletRequest();
    Actor actor;
    try {
      actor = actors.resolve(req);
    } catch (ApiException e) {
      response.setStatusCode(HttpStatus.UNAUTHORIZED);
      return false;
    }
    UUID workspaceId;
    UUID sheetId;
    try {
      workspaceId = UUID.fromString(m.group(1));
      sheetId = UUID.fromString(m.group(2));
    } catch (IllegalArgumentException e) {
      response.setStatusCode(HttpStatus.BAD_REQUEST);
      return false;
    }
    attributes.put("userId", actor.userId());
    attributes.put("sessionId", actor.sessionId());
    attributes.put("workspaceId", workspaceId);
    attributes.put("sheetId", sheetId);
    attributes.put("protocol", req.getParameter("protocol"));
    return true;
  }

  @Override
  public void afterHandshake(ServerHttpRequest request, ServerHttpResponse response, WebSocketHandler wsHandler, Exception exception) {}

  @Override
  public void afterConnectionEstablished(WebSocketSession raw) throws Exception {
    WebSocketSession session = new ConcurrentWebSocketSessionDecorator(raw, 10_000, 8 * 1024 * 1024,
        ConcurrentWebSocketSessionDecorator.OverflowStrategy.TERMINATE);
    Map<String, Object> a = raw.getAttributes();
    if (!String.valueOf(Protocol.VERSION).equals(a.get("protocol"))) {
      session.close(new CloseStatus(Protocol.PROTOCOL_MISMATCH, "protocol mismatch"));
      return;
    }
    a.put("collab.session", session);
    try {
      CollabHub.Setup s = hub.open(session, (UUID) a.get("userId"), (UUID) a.get("sessionId"), (UUID) a.get("workspaceId"),
          (UUID) a.get("sheetId"));
      if (s != null) {
        a.put(SETUP, s);
      }
    } catch (RuntimeException e) {
      session.close(new CloseStatus(Protocol.GOING_AWAY, "setup failed"));
    }
  }

  @Override
  protected void handleBinaryMessage(WebSocketSession raw, BinaryMessage message) {
    CollabHub.Setup s = (CollabHub.Setup) raw.getAttributes().get(SETUP);
    WebSocketSession session = (WebSocketSession) raw.getAttributes().get("collab.session");
    if (s == null || session == null) {
      return;
    }
    ByteBuffer buf = message.getPayload();
    byte[] bytes = new byte[buf.remaining()];
    buf.get(bytes);
    hub.onFrame(session, s, bytes);
  }

  @Override
  protected void handlePongMessage(WebSocketSession raw, PongMessage message) {
    CollabHub.Setup s = (CollabHub.Setup) raw.getAttributes().get(SETUP);
    if (s != null) {
      hub.pong(s);
    }
  }

  @Override
  public void afterConnectionClosed(WebSocketSession raw, CloseStatus status) {
    hub.closed((CollabHub.Setup) raw.getAttributes().get(SETUP));
  }

  @Override
  public void handleTransportError(WebSocketSession raw, Throwable exception) {
    hub.closed((CollabHub.Setup) raw.getAttributes().get(SETUP));
  }
}
