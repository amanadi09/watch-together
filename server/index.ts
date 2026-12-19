import "dotenv/config";
import express from "express";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { Server, Socket } from "socket.io";

type PlaybackMessage = {
  type: "PLAY" | "PAUSE" | "SEEK" | "CURRENT_TIMESTAMP" | "MOVIE_LOADED";
  currentTime?: number;
  paused?: boolean;
  movie?: { name: string; size: number; hash: string };
};
type SignalDescription = { type?: "offer" | "answer" | "pranswer" | "rollback"; sdp?: string };
type SignalCandidate = {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
};
type IceServerConfig = { urls: string | string[]; username?: string; credential?: string };

type RoomParticipant = { id: string; slot: number; socketId: string | null };
type Room = {
  participants: Map<string, RoomParticipant>;
  playback?: PlaybackMessage;
  lastActivity: number;
};

type ClientToServerEvents = {
  "room:create": (identity: string, callback: (result: RoomResult) => void) => void;
  "room:join": (roomId: string, identity: string, callback: (result: RoomResult) => void) => void;
  "room:leave": (roomId: string) => void;
  signal: (roomId: string, payload: { description?: SignalDescription; candidate?: SignalCandidate }) => void;
  "playback:event": (roomId: string, event: PlaybackMessage) => void;
  chat: (roomId: string, text: string) => void;
};

type ServerToClientEvents = {
  "room:peer-status": (online: boolean) => void;
  "room:playback-state": (event: PlaybackMessage) => void;
  "room:error": (message: string) => void;
  "peer:ready": () => void;
  signal: (payload: { description?: SignalDescription; candidate?: SignalCandidate }) => void;
  "playback:event": (event: PlaybackMessage) => void;
  chat: (message: { text: string; sentAt: number }) => void;
};

type RoomResult = { ok: true; roomId: string; slot: number } | { ok: false; error: string };
const rooms = new Map<string, Room>();
const disconnectGraceMs = 60_000;
const roomExpiryMs = 30 * 60_000;
setInterval(() => {
  const now = Date.now();
  for (const [roomId, room] of rooms) {
    const online = [...room.participants.values()].some((participant) => participant.socketId);
    if (!online && now - room.lastActivity > roomExpiryMs) rooms.delete(roomId);
  }
}, 10 * 60_000).unref();
const app = express();
const httpServer = createServer(app);

const clientOrigin = process.env.CLIENT_ORIGIN;
const io = new Server<ClientToServerEvents, ServerToClientEvents>(httpServer, {
  cors: clientOrigin ? { origin: clientOrigin } : undefined,
  maxHttpBufferSize: 64 * 1024,
  pingInterval: 25_000,
  pingTimeout: 20_000,
});

app.use("/api", (request, response, next) => {
  const origin = request.get("origin");
  if (!clientOrigin) {
    response.setHeader("Access-Control-Allow-Origin", "*");
  } else if (origin === clientOrigin) {
    response.setHeader("Access-Control-Allow-Origin", clientOrigin);
    response.setHeader("Vary", "Origin");
  }
  if (request.method === "OPTIONS") {
    response.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    response.sendStatus(204);
    return;
  }
  next();
});

app.get("/api/config", (_request, response) => {
  const urls = (process.env.TURN_URLS ?? "")
    .split(",")
    .map((url) => url.trim())
    .filter(Boolean);
  const iceServers: IceServerConfig[] = [{ urls: "stun:stun.l.google.com:19302" }];
  if (urls.length && process.env.TURN_USERNAME && process.env.TURN_PASSWORD) {
    iceServers.push({
      urls,
      username: process.env.TURN_USERNAME,
      credential: process.env.TURN_PASSWORD,
    });
  }
  response.json({ iceServers });
});

app.get("/health", (_request, response) => response.json({ ok: true }));

if (process.env.NODE_ENV === "production") {
  const root = path.dirname(fileURLToPath(import.meta.url));
  const frontend = path.resolve(root, "../dist");
  app.use(express.static(frontend));
  app.get("*", (_request, response) => response.sendFile(path.join(frontend, "index.html")));
}

function isValidIdentity(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9-]{8,80}$/.test(value);
}

function cleanRoom(roomId: string): void {
  const room = rooms.get(roomId);
  if (!room) return;
  if (room.participants.size === 0 && Date.now() - room.lastActivity > roomExpiryMs) {
    rooms.delete(roomId);
  }
}

function attachParticipant(
  socket: Socket<ClientToServerEvents, ServerToClientEvents>,
  roomId: string,
  identity: string,
  create: boolean,
  callback: (result: RoomResult) => void,
): void {
  if (!isValidIdentity(identity)) {
    callback({ ok: false, error: "Invalid participant identity. Refresh and try again." });
    return;
  }
  let room = rooms.get(roomId);
  if (!room && create) {
    room = { participants: new Map(), lastActivity: Date.now() };
    rooms.set(roomId, room);
  }
  if (!room) {
    callback({ ok: false, error: "Room not found. Ask the host for a new invite link." });
    return;
  }
  let participant = room.participants.get(identity);
  if (!participant && room.participants.size >= 2) {
    callback({ ok: false, error: "This private room already has two participants." });
    return;
  }
  if (!participant) {
    const occupied = new Set([...room.participants.values()].map(({ slot }) => slot));
    const slot = occupied.has(0) ? 1 : 0;
    participant = { id: identity, slot, socketId: null };
    room.participants.set(identity, participant);
  }
  if (participant.socketId && participant.socketId !== socket.id) {
    const previous = io.sockets.sockets.get(participant.socketId);
    previous?.disconnect(true);
  }
  participant.socketId = socket.id;
  room.lastActivity = Date.now();
  socket.data.roomId = roomId;
  socket.data.identity = identity;
  socket.join(roomId);
  callback({ ok: true, roomId, slot: participant.slot });

  const onlineCount = [...room.participants.values()].filter((item) => item.socketId).length;
  socket.emit("room:peer-status", onlineCount === 2);
  if (room.playback) socket.emit("room:playback-state", room.playback);
  socket.to(roomId).emit("room:peer-status", onlineCount === 2);
  if (onlineCount === 2) io.to(roomId).emit("peer:ready");
}

io.on("connection", (socket) => {
  socket.on("room:create", (identity, callback) => {
    let roomId = randomBytes(5).toString("base64url").toUpperCase();
    while (rooms.has(roomId)) roomId = randomBytes(5).toString("base64url").toUpperCase();
    attachParticipant(socket, roomId, identity, true, callback);
  });

  socket.on("room:join", (roomId, identity, callback) => {
    if (typeof roomId !== "string" || !/^[A-Z0-9_-]{5,20}$/i.test(roomId)) {
      callback({ ok: false, error: "Enter a valid room ID." });
      return;
    }
    attachParticipant(socket, roomId.toUpperCase(), identity, false, callback);
  });

  socket.on("signal", (roomId, payload) => {
    if (!payload || (!payload.description && !payload.candidate)) return;
    const room = rooms.get(roomId);
    const identity = socket.data.identity;
    const participant = identity ? room?.participants.get(identity) : undefined;
    if (!participant || participant.socketId !== socket.id) return;
    for (const other of room!.participants.values()) {
      if (other.id !== identity && other.socketId) {
        io.to(other.socketId).emit("signal", payload);
      }
    }
  });

  socket.on("playback:event", (roomId, event) => {
    const room = rooms.get(roomId);
    const identity = socket.data.identity;
    const participant = identity ? room?.participants.get(identity) : undefined;
    if (!participant || participant.socketId !== socket.id || !event) return;
    const allowed = ["PLAY", "PAUSE", "SEEK", "CURRENT_TIMESTAMP", "MOVIE_LOADED"];
    if (!allowed.includes(event.type)) return;
    if (event.type === "MOVIE_LOADED") {
      if (!event.movie || typeof event.movie.name !== "string" || event.movie.name.length > 255) return;
      if (!Number.isFinite(event.movie.size) || event.movie.size < 0 || !/^[a-f0-9]{64}$/i.test(event.movie.hash)) return;
    } else if (event.currentTime !== undefined && (!Number.isFinite(event.currentTime) || event.currentTime < 0)) {
      return;
    }
    room!.playback = event;
    room!.lastActivity = Date.now();
    socket.to(roomId).emit("playback:event", event);
  });

  socket.on("chat", (roomId, text) => {
    const room = rooms.get(roomId);
    const identity = socket.data.identity;
    const participant = identity ? room?.participants.get(identity) : undefined;
    if (!participant || participant.socketId !== socket.id || typeof text !== "string") return;
    const message = text.trim().slice(0, 1000);
    if (message) socket.to(roomId).emit("chat", { text: message, sentAt: Date.now() });
  });

  socket.on("room:leave", (roomId) => {
    const identity = socket.data.identity;
    const room = rooms.get(roomId);
    const participant = identity ? room?.participants.get(identity) : undefined;
    if (!room || !identity || !participant || participant.socketId !== socket.id) return;
    room.participants.delete(identity);
    room.lastActivity = Date.now();
    socket.leave(roomId);
    socket.data.roomId = undefined;
    socket.data.identity = undefined;
    socket.to(roomId).emit("room:peer-status", false);
    cleanRoom(roomId);
  });

  socket.on("disconnect", () => {
    const roomId = socket.data.roomId;
    const identity = socket.data.identity;
    const room = roomId ? rooms.get(roomId) : undefined;
    const participant = identity ? room?.participants.get(identity) : undefined;
    if (!room || !roomId || !identity || !participant || participant.socketId !== socket.id) return;
    participant.socketId = null;
    room.lastActivity = Date.now();
    socket.to(roomId).emit("room:peer-status", false);
    setTimeout(() => {
      const currentRoom = rooms.get(roomId);
      const current = currentRoom?.participants.get(identity);
      if (current?.socketId === null) {
        currentRoom!.participants.delete(identity);
        currentRoom!.lastActivity = Date.now();
        cleanRoom(roomId);
        io.to(roomId).emit("room:peer-status", false);
      }
    }, disconnectGraceMs).unref();
  });
});

const port = Number(process.env.PORT ?? 3001);
httpServer.listen(port, "0.0.0.0", () => {
  console.log(`Watch Together server listening on port ${port}`);
});
