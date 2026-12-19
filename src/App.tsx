import { useCallback, useEffect, useRef, useState } from "react";
import { io, Socket } from "socket.io-client";
import { sha256 } from "@noble/hashes/sha256";

type PlaybackEvent = {
  type: "PLAY" | "PAUSE" | "SEEK" | "CURRENT_TIMESTAMP" | "MOVIE_LOADED";
  currentTime?: number;
  paused?: boolean;
  movie?: { name: string; size: number; hash: string };
};
type SignalMessage = { description?: RTCSessionDescriptionInit; candidate?: RTCIceCandidateInit };
type ServerEvents = {
  "room:peer-status": (online: boolean) => void;
  "room:playback-state": (event: PlaybackEvent) => void;
  "room:error": (message: string) => void;
  "peer:ready": () => void;
  signal: (payload: SignalMessage) => void;
  "playback:event": (event: PlaybackEvent) => void;
};
type ClientEvents = {
  "room:create": (identity: string, callback: (result: RoomResult) => void) => void;
  "room:join": (roomId: string, identity: string, callback: (result: RoomResult) => void) => void;
  "room:leave": (roomId: string) => void;
  signal: (roomId: string, payload: SignalMessage) => void;
  "playback:event": (roomId: string, event: PlaybackEvent) => void;
};
type RoomResult = { ok: true; roomId: string; slot: number } | { ok: false; error: string };
type Quality = "auto" | "240" | "180" | "96" | "audio";
type VideoQuality = Exclude<Quality, "auto">;
type IceConfig = { iceServers: RTCIceServer[] };

const serverUrl = import.meta.env.VITE_SERVER_URL?.replace(/\/+$/, "") || undefined;

const qualityOptions: Record<VideoQuality, { width: number; height: number; bitrate: number }> = {
  "240": { width: 426, height: 240, bitrate: 120_000 },
  "180": { width: 320, height: 180, bitrate: 100_000 },
  "96": { width: 160, height: 90, bitrate: 55_000 },
  audio: { width: 0, height: 0, bitrate: 0 },
};

function getIdentity(): string {
  const saved = localStorage.getItem("watch-together-identity");
  if (saved && /^[a-zA-Z0-9-]{8,80}$/.test(saved)) return saved;
  const identity = crypto.randomUUID();
  localStorage.setItem("watch-together-identity", identity);
  return identity;
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds)) return "0:00";
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

async function hashFile(file: File): Promise<string> {
  const hash = sha256.create();
  const chunkSize = 8 * 1024 * 1024;
  for (let offset = 0; offset < file.size; offset += chunkSize) {
    const chunk = await file.slice(offset, offset + chunkSize).arrayBuffer();
    hash.update(new Uint8Array(chunk));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  return Array.from(hash.digest(), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export default function App() {
  const [socket, setSocket] = useState<Socket<ServerEvents, ClientEvents> | null>(null);
  const [connected, setConnected] = useState(false);
  const [connectError, setConnectError] = useState(false);
  const [roomId, setRoomId] = useState("");
  const [roomInput, setRoomInput] = useState(new URLSearchParams(location.search).get("room") ?? "");
  const [peerOnline, setPeerOnline] = useState(false);
  const [callActive, setCallActive] = useState(false);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [callStatus, setCallStatus] = useState("Not connected");
  const [error, setError] = useState("");
  const [cameraOn, setCameraOn] = useState(true);
  const [micOn, setMicOn] = useState(true);
  const [quality, setQuality] = useState<Quality>("auto");
  const [autoEnabled, setAutoEnabled] = useState(true);
  const [movieFile, setMovieFile] = useState<File | null>(null);
  const [movieUrl, setMovieUrl] = useState("");
  const [localHash, setLocalHash] = useState("");
  const [hashing, setHashing] = useState(false);
  const [remoteMovie, setRemoteMovie] = useState<PlaybackEvent["movie"]>();
  const [qualityNote, setQualityNote] = useState("Auto quality starts at 180p");
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const localVideo = useRef<HTMLVideoElement>(null);
  const localCameraVideo = useRef<HTMLVideoElement>(null);
  const remoteVideo = useRef<HTMLVideoElement>(null);
  const socketRef = useRef<Socket<ServerEvents, ClientEvents> | null>(null);
  const peerRef = useRef<RTCPeerConnection | null>(null);
  const peerCreationRef = useRef<Promise<RTCPeerConnection | null> | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const roomRef = useRef("");
  const politeRef = useRef(false);
  const makingOffer = useRef(false);
  const ignoreOffer = useRef(false);
  const settingRemoteAnswer = useRef(false);
  const pendingCandidates = useRef<RTCIceCandidateInit[]>([]);
  const suppressEvents = useRef(new Set<string>());
  const autoQualityRef = useRef<VideoQuality>("180");
  const badStatsRef = useRef(0);
  const goodStatsRef = useRef(0);
  const pendingPlaybackRef = useRef<PlaybackEvent | null>(null);
  const cameraOnRef = useRef(true);
  const reconnectAttempts = useRef(0);

  const emitPlayback = useCallback((event: PlaybackEvent) => {
    if (roomRef.current) socketRef.current?.emit("playback:event", roomRef.current, event);
  }, []);

  const updateRoom = useCallback((nextRoom: string, nextSlot: number) => {
    roomRef.current = nextRoom;
    politeRef.current = nextSlot === 1;
    setRoomId(nextRoom);
    sessionStorage.setItem("watch-together-room", nextRoom);
    history.replaceState(null, "", `/?room=${encodeURIComponent(nextRoom)}`);
    setError("");
  }, []);

  const joinRoom = useCallback((target: string) => {
    const activeSocket = socketRef.current;
    if (!activeSocket?.connected) {
      setError("Signalling server is reconnecting. Try again when it is online.");
      return;
    }
    activeSocket.emit("room:join", target.trim().toUpperCase(), getIdentity(), (result) => {
      if (!result.ok) {
        setError(result.error);
        return;
      }
      updateRoom(result.roomId, result.slot);
    });
  }, [updateRoom]);

  useEffect(() => {
    const activeSocket: Socket<ServerEvents, ClientEvents> = io(serverUrl, {
      reconnectionAttempts: 12,
      reconnectionDelay: 500,
      reconnectionDelayMax: 3000,
      timeout: 10_000,
    });
    socketRef.current = activeSocket;
    setSocket(activeSocket);
    activeSocket.on("connect", () => {
      setConnected(true);
      setConnectError(false);
      setError("");
      reconnectAttempts.current = 0;
      const savedRoom =
        roomRef.current ||
        new URLSearchParams(location.search).get("room") ||
        sessionStorage.getItem("watch-together-room");
      if (savedRoom) joinRoom(savedRoom);
    });
    activeSocket.on("disconnect", () => {
      setConnected(false);
      setPeerOnline(false);
      setCallStatus("Signalling disconnected; reconnecting…");
    });
    activeSocket.on("connect_error", () => {
      setCallStatus("Unable to reach signalling server");
      setConnectError(true);
    });
    activeSocket.on("room:peer-status", (online) => setPeerOnline(online));
    activeSocket.on("room:error", setError);
    activeSocket.on("peer:ready", () => {
      const pc = peerRef.current;
      if (pc && pc.connectionState !== "connected") {
        try {
          pc.restartIce();
        } catch {
          setCallStatus("Reconnecting call…");
        }
      }
    });
    activeSocket.on("signal", async (message) => {
      let pc = peerRef.current;
      if (!pc) pc = await createPeerConnection();
      if (!pc) return;
      try {
        if (message.description) {
          const description = message.description;
          const readyForOffer =
            !makingOffer.current &&
            (pc.signalingState === "stable" || settingRemoteAnswer.current);
          const collision = description.type === "offer" && !readyForOffer;
          ignoreOffer.current = !politeRef.current && collision;
          if (ignoreOffer.current) return;
          settingRemoteAnswer.current = description.type === "answer";
          await pc.setRemoteDescription(description);
          settingRemoteAnswer.current = false;
          if (!ignoreOffer.current) {
            const candidates = pendingCandidates.current.splice(0);
            for (const candidate of candidates) await pc.addIceCandidate(candidate);
          }
          if (description.type === "offer") {
            await pc.setLocalDescription();
            activeSocket.emit("signal", roomRef.current, { description: pc.localDescription ?? undefined });
          }
        } else if (message.candidate) {
          if (ignoreOffer.current) return;
          if (!pc.remoteDescription) {
            pendingCandidates.current.push(message.candidate);
          } else {
            await pc.addIceCandidate(message.candidate);
          }
        }
      } catch (signalError) {
        setError(`Call negotiation failed: ${signalError instanceof Error ? signalError.message : "unknown error"}`);
      }
    });
    activeSocket.on("room:playback-state", (event) => {
      if (event.type !== "MOVIE_LOADED") applyRemotePlayback(event);
    });
    activeSocket.on("playback:event", (event) => {
      if (event.type === "MOVIE_LOADED") {
        setRemoteMovie(event.movie);
        return;
      }
      applyRemotePlayback(event);
    });
    return () => {
      activeSocket.disconnect();
      peerRef.current?.close();
      localStreamRef.current?.getTracks().forEach((track) => track.stop());
      if (movieUrl) URL.revokeObjectURL(movieUrl);
    };
    // Socket event handlers intentionally use the latest refs for connection state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const createPeerConnection = useCallback(async () => {
    if (peerRef.current) return peerRef.current;
    if (peerCreationRef.current) return peerCreationRef.current;
    const creation = (async (): Promise<RTCPeerConnection | null> => {
      try {
        const response = await fetch(`${serverUrl ?? ""}/api/config`);
        if (!response.ok) throw new Error("Unable to load WebRTC server configuration");
        const config = (await response.json()) as IceConfig;
        const pc = new RTCPeerConnection({ iceServers: config.iceServers, bundlePolicy: "max-bundle" });
        peerRef.current = pc;
        pc.onicecandidate = ({ candidate }) => {
          if (candidate && roomRef.current) {
            socketRef.current?.emit("signal", roomRef.current, { candidate: candidate.toJSON() });
          }
        };
        pc.ontrack = (event) => {
          const stream = event.streams[0] ?? new MediaStream([event.track]);
          setRemoteStream(stream);
          setCallStatus("Call connected");
          if (remoteVideo.current) {
            remoteVideo.current.srcObject = stream;
            void remoteVideo.current.play().catch(() => {
              setCallStatus("Tap your partner's video to enable playback");
            });
          }
        };
        pc.onconnectionstatechange = () => {
          setCallStatus(
            pc.connectionState === "connected"
              ? localStreamRef.current ? "Connected; waiting for partner media" : "Partner connected; enable your camera & mic"
              : `Call ${pc.connectionState}`,
          );
          if (pc.connectionState === "failed" && reconnectAttempts.current < 3) {
            reconnectAttempts.current += 1;
            setTimeout(() => {
              if (peerRef.current === pc) pc.restartIce();
            }, 1200 * reconnectAttempts.current);
          }
        };
        pc.oniceconnectionstatechange = () => {
          if (pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") {
            reconnectAttempts.current = 0;
          }
          if (pc.iceConnectionState === "disconnected") {
            setCallStatus("Call interrupted; trying to reconnect…");
            window.setTimeout(() => {
              if (pc.iceConnectionState === "disconnected" && reconnectAttempts.current < 3) {
                reconnectAttempts.current += 1;
                pc.restartIce();
              }
            }, 4000);
          }
        };
        pc.onnegotiationneeded = async () => {
          try {
            makingOffer.current = true;
            await pc.setLocalDescription();
            if (roomRef.current) {
              socketRef.current?.emit("signal", roomRef.current, { description: pc.localDescription ?? undefined });
            }
          } catch (negotiationError) {
            setError(`Could not start call: ${negotiationError instanceof Error ? negotiationError.message : "unknown error"}`);
          } finally {
            makingOffer.current = false;
          }
        };
        return pc;
      } catch (connectionError) {
        setError(`Could not configure the call: ${connectionError instanceof Error ? connectionError.message : "unknown error"}`);
        return null;
      }
    })();
    peerCreationRef.current = creation;
    try {
      return await creation;
    } finally {
      if (peerCreationRef.current === creation) peerCreationRef.current = null;
    }
  }, []);

  const configureSender = useCallback((sender: RTCRtpSender, kind: string) => {
    if (kind === "audio") {
      const codecs = RTCRtpSender.getCapabilities?.("audio")?.codecs ?? [];
      const opus = codecs.filter((codec) => codec.mimeType.toLowerCase() === "audio/opus");
      const transceiver = peerRef.current?.getTransceivers().find((item) => item.sender === sender);
      if (opus.length && transceiver) {
        try {
          transceiver.setCodecPreferences([...opus, ...codecs.filter((codec) => !opus.includes(codec))]);
        } catch {
          setQualityNote("Using browser-selected audio codec");
        }
      }
    }
    const activeQuality = quality === "auto" ? autoQualityRef.current : quality;
    const parameters = sender.getParameters();
    if (!parameters.encodings?.length) return;
    if (kind === "audio") {
      parameters.encodings[0].maxBitrate = 24_000;
    } else {
      const setting = qualityOptions[activeQuality];
      parameters.encodings[0].maxBitrate = setting.bitrate || 100_000;
      parameters.encodings[0].maxFramerate = activeQuality === "240" ? 10 : 8;
      parameters.degradationPreference = "maintain-framerate";
    }
    void sender.setParameters(parameters).catch(() => setQualityNote("This browser limits manual bitrate control"));
  }, [quality]);

  const applyQuality = useCallback(async (selected: Quality) => {
    const activeQuality = selected === "auto" ? autoQualityRef.current : selected;
    const setting = qualityOptions[activeQuality];
    for (const track of localStreamRef.current?.getVideoTracks() ?? []) {
      track.enabled = activeQuality !== "audio" && cameraOnRef.current;
      if (activeQuality !== "audio") {
        try {
          await track.applyConstraints({
            width: { ideal: setting.width },
            height: { ideal: setting.height },
            frameRate: { ideal: activeQuality === "240" ? 10 : 8, max: activeQuality === "240" ? 10 : 8 },
          });
        } catch {
          setQualityNote("Camera kept its supported resolution");
        }
      }
    }
    for (const sender of peerRef.current?.getSenders() ?? []) configureSender(sender, sender.track?.kind ?? "");
    setQualityNote(selected === "auto" ? `Automatic quality: ${activeQuality === "audio" ? "audio only" : `${activeQuality}p`}` : `${activeQuality === "audio" ? "Audio only" : `${activeQuality}p`} selected`);
  }, [configureSender]);

  useEffect(() => {
    if (localStream) void applyQuality(quality);
  }, [localStream, quality, applyQuality]);

  const applyRemotePlayback = useCallback((event: PlaybackEvent) => {
    const video = localVideo.current;
    if (!video) {
      pendingPlaybackRef.current = event;
      return;
    }
    const type = event.type;
    if (type === "CURRENT_TIMESTAMP") {
      if (video.paused || event.currentTime === undefined) return;
      const drift = event.currentTime - video.currentTime;
      if (Math.abs(drift) > 1.25) {
        suppressEvents.current.add("SEEK");
        video.currentTime = event.currentTime;
        window.setTimeout(() => suppressEvents.current.delete("SEEK"), 600);
      } else if (Math.abs(drift) > 0.25) {
        video.playbackRate = drift > 0 ? 1.04 : 0.96;
        window.setTimeout(() => {
          if (localVideo.current) localVideo.current.playbackRate = 1;
        }, 1800);
      }
      return;
    }
    if (event.currentTime !== undefined && Math.abs(video.currentTime - event.currentTime) > 0.15) {
      suppressEvents.current.add("SEEK");
      video.currentTime = event.currentTime;
      window.setTimeout(() => suppressEvents.current.delete("SEEK"), 600);
    }
    if (type === "PLAY") {
      suppressEvents.current.add("PLAY");
      void video.play().catch(() => setError("Tap play on the movie to allow synchronized playback."));
      window.setTimeout(() => suppressEvents.current.delete("PLAY"), 700);
    } else if (type === "PAUSE") {
      suppressEvents.current.add("PAUSE");
      video.pause();
      window.setTimeout(() => suppressEvents.current.delete("PAUSE"), 700);
    } else if (type === "SEEK" && event.paused === false) {
      suppressEvents.current.add("PLAY");
      void video.play().catch(() => setError("Tap play on the movie to allow synchronized playback."));
      window.setTimeout(() => suppressEvents.current.delete("PLAY"), 700);
    }
  }, []);

  const startCall = useCallback(async () => {
    setError("");
    try {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          video: { width: { ideal: 320 }, height: { ideal: 180 }, frameRate: { ideal: 8, max: 8 } },
        });
      } catch (videoError) {
        if (videoError instanceof DOMException && videoError.name === "NotFoundError") {
          throw new Error("No camera or microphone was found.");
        }
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
        setError("Camera permission or access was unavailable. Continuing with microphone audio only.");
        setCameraOn(false);
        cameraOnRef.current = false;
      }
      localStreamRef.current = stream;
      setLocalStream(stream);
      if (localCameraVideo.current) localCameraVideo.current.srcObject = stream;
      setCallActive(true);
      const pc = await createPeerConnection();
      if (!pc) throw new Error("Could not establish the peer connection.");
      for (const track of stream.getTracks()) {
        const sender = pc.addTrack(track, stream);
        configureSender(sender, track.kind);
      }
      await applyQuality(quality);
    } catch (callError) {
      setCallActive(false);
      setError(callError instanceof Error ? callError.message : "Allow camera and microphone access, then try again.");
    }
  }, [applyQuality, configureSender, createPeerConnection, quality]);

  const leaveCall = useCallback(() => {
    peerRef.current?.close();
    peerRef.current = null;
    pendingCandidates.current = [];
    localStreamRef.current?.getTracks().forEach((track) => track.stop());
    localStreamRef.current = null;
    setLocalStream(null);
    setRemoteStream(null);
    if (localCameraVideo.current) localCameraVideo.current.srcObject = null;
    if (remoteVideo.current) remoteVideo.current.srcObject = null;
    setCallActive(false);
    setCallStatus("Not connected");
    reconnectAttempts.current = 0;
  }, []);

  useEffect(() => {
    if (!callActive || !peerRef.current) return;
    const timer = window.setInterval(async () => {
      const pc = peerRef.current;
      if (!pc) return;
      try {
        const stats = await pc.getStats();
        let rtt = 0;
        let available = 0;
        let loss = 0;
        for (const report of stats.values()) {
          if (report.type === "candidate-pair" && report.state === "succeeded" && report.nominated) {
            rtt = report.currentRoundTripTime ?? rtt;
            available = report.availableOutgoingBitrate ?? available;
          }
          if (report.type === "inbound-rtp" && report.kind === "video") {
            const received = report.packetsReceived ?? 0;
            const lost = report.packetsLost ?? 0;
            loss = received + lost > 0 ? Math.max(loss, lost / (received + lost)) : loss;
          }
        }
        if (!autoEnabled) return;
        let target: VideoQuality;
        if (rtt > 1.3 || loss > 0.2 || (available > 0 && available < 90_000)) target = "audio";
        else if (rtt > 0.85 || loss > 0.12 || (available > 0 && available < 180_000)) target = "96";
        else if (rtt > 0.55 || loss > 0.07 || (available > 0 && available < 300_000)) target = "180";
        else target = "240";
        const current = autoQualityRef.current;
        const rank: Record<Quality, number> = { audio: 0, "96": 1, "180": 2, "240": 3, auto: 3 };
        if (rank[target] < rank[current]) {
          badStatsRef.current += 1;
          goodStatsRef.current = 0;
          if (badStatsRef.current >= 2 && target !== current) {
            autoQualityRef.current = target;
            badStatsRef.current = 0;
            await applyQuality("auto");
          }
        } else if (rank[target] > rank[current]) {
          goodStatsRef.current += 1;
          badStatsRef.current = 0;
          if (goodStatsRef.current >= 4) {
            autoQualityRef.current = target;
            goodStatsRef.current = 0;
            await applyQuality("auto");
          }
        } else {
          badStatsRef.current = 0;
          goodStatsRef.current = 0;
        }
      } catch {
        setQualityNote("Connection stats unavailable; using current quality");
      }
    }, 3000);
    return () => window.clearInterval(timer);
  }, [applyQuality, autoEnabled, callActive]);

  useEffect(() => {
    if (!roomId || !movieFile) return;
    const timer = window.setInterval(() => {
      const video = localVideo.current;
      if (video && movieFile) {
        emitPlayback({ type: "CURRENT_TIMESTAMP", currentTime: video.currentTime, paused: video.paused });
      }
    }, 3000);
    return () => window.clearInterval(timer);
  }, [emitPlayback, movieFile, roomId]);

  const createRoom = () => {
    if (!socket?.connected) return;
    socket.emit("room:create", getIdentity(), (result) => {
      if (!result.ok) setError(result.error);
      else updateRoom(result.roomId, result.slot);
    });
  };

  const leaveRoom = () => {
    if (roomId) socket?.emit("room:leave", roomId);
    leaveCall();
    roomRef.current = "";
    setRoomId("");
    setPeerOnline(false);
    setRemoteMovie(undefined);
    sessionStorage.removeItem("watch-together-room");
    history.replaceState(null, "", "/");
  };

  const selectMovie = (file?: File) => {
    if (!file) return;
    if (!file.type.startsWith("video/") && !/\.(mp4|webm|ogv|mov)$/i.test(file.name)) {
      setError("Choose a video file, such as MP4 or WebM.");
      return;
    }
    if (movieUrl) URL.revokeObjectURL(movieUrl);
    const url = URL.createObjectURL(file);
    setMovieFile(file);
    setMovieUrl(url);
    setLocalHash("");
  };

  const calculateHash = async () => {
    if (!movieFile) return;
    setHashing(true);
    setError("");
    try {
      const hash = await hashFile(movieFile);
      setLocalHash(hash);
      emitPlayback({
        type: "MOVIE_LOADED",
        movie: { name: movieFile.name, size: movieFile.size, hash },
      });
    } catch (hashError) {
      setError(`Could not hash movie: ${hashError instanceof Error ? hashError.message : "unknown error"}`);
    } finally {
      setHashing(false);
    }
  };

  const setCameraEnabled = (enabled: boolean) => {
    cameraOnRef.current = enabled;
    setCameraOn(enabled);
    for (const track of localStreamRef.current?.getVideoTracks() ?? []) track.enabled = enabled;
    if (quality === "audio" && enabled) {
      setQuality("auto");
      setAutoEnabled(true);
      void applyQuality("auto");
    }
  };

  const matches = localHash && remoteMovie?.hash
    ? localHash === remoteMovie.hash
    : movieFile && remoteMovie
      ? movieFile.size === remoteMovie.size
      : false;

  return (
    <main className="app-shell">
      <header className="topbar">
        <div>
          <h1>Watch Together</h1>
          <p>Private two-person movie night</p>
        </div>
        <span className={`server-status ${connected ? "online" : ""}`}>
          <i /> {connected ? "Signalling online" : connectError ? "Signalling unavailable" : "Connecting…"}
        </span>
      </header>

      {!roomId ? (
        <section className="welcome card">
          <h2>Watch your local movie together</h2>
          <p>Your movie stays on your device. Only call media and small sync messages use the network.</p>
          <button className="primary" onClick={createRoom} disabled={!connected}>Create private room</button>
          <div className="divider"><span>or join with an invite ID</span></div>
          <form className="join-form" onSubmit={(event) => { event.preventDefault(); joinRoom(roomInput); }}>
            <input aria-label="Room ID" value={roomInput} onChange={(event) => setRoomInput(event.target.value)} placeholder="Room ID" maxLength={20} />
            <button disabled={!connected || !roomInput.trim()}>Join room</button>
          </form>
          <p className="privacy-note">No accounts. Exactly two people per room. Choose your movie locally.</p>
          {!connected && connectError && (
            <p className="error">
              Signalling backend unavailable. If this frontend is on Vercel, deploy the Node backend separately and set
              <code> VITE_SERVER_URL</code>.
              <button className="small-button" onClick={() => socketRef.current?.connect()}>Retry</button>
            </p>
          )}
          {error && <p className="error">{error}</p>}
        </section>
      ) : (
        <>
          <section className="room-bar card">
            <div className="room-info">
              <span className="eyebrow">PRIVATE ROOM</span>
              <strong>{roomId}</strong>
              <span className={peerOnline && connected ? "peer-online" : "peer-waiting"}>
                {!connected ? "Reconnecting…" : peerOnline ? "Partner connected" : "Waiting for partner"}
              </span>
            </div>
            <div className="room-actions">
              {!connected && <button onClick={() => socketRef.current?.connect()}>Retry connection</button>}
              <button onClick={() => void navigator.clipboard?.writeText(`${location.origin}/?room=${roomId}`).then(() => setQualityNote("Invite link copied"))}>Copy invite link</button>
              <button className="quiet" onClick={leaveRoom}>Leave room</button>
            </div>
          </section>
          <section className="main-grid">
            <div className="movie-column">
              <section className="movie-card card">
                <div className="section-heading">
                  <div><h2>Local movie</h2><p>Each person opens their own copy. No movie file is uploaded or sent.</p></div>
                  <label className="file-button">
                    Choose video
                    <input type="file" accept="video/mp4,video/webm,video/ogg,video/quicktime,.ogv" onChange={(event) => selectMovie(event.target.files?.[0])} />
                  </label>
                </div>
                <div className="movie-player">
                  {movieUrl ? (
                    <video
                      ref={localVideo}
                      src={movieUrl}
                      controls
                      playsInline
                      onPlay={() => { if (!suppressEvents.current.has("PLAY")) emitPlayback({ type: "PLAY", currentTime: localVideo.current?.currentTime ?? 0, paused: false }); }}
                      onPause={() => { if (!suppressEvents.current.has("PAUSE")) emitPlayback({ type: "PAUSE", currentTime: localVideo.current?.currentTime ?? 0, paused: true }); }}
                      onSeeked={() => { if (!suppressEvents.current.has("SEEK")) emitPlayback({ type: "SEEK", currentTime: localVideo.current?.currentTime ?? 0, paused: localVideo.current?.paused ?? true }); }}
                      onLoadedMetadata={() => {
                        const video = localVideo.current;
                        if (!video) return;
                        setDuration(video.duration || 0);
                        if (pendingPlaybackRef.current) {
                          const pending = pendingPlaybackRef.current;
                          pendingPlaybackRef.current = null;
                          const time = Math.min(pending.currentTime ?? 0, video.duration || 0);
                          video.currentTime = time;
                          if (pending.type === "CURRENT_TIMESTAMP") {
                            applyRemotePlayback({ type: pending.paused ? "PAUSE" : "PLAY", currentTime: time, paused: pending.paused });
                          } else {
                            applyRemotePlayback({ ...pending, currentTime: time });
                          }
                        }
                      }}
                      onTimeUpdate={() => setCurrentTime(localVideo.current?.currentTime ?? 0)}
                      onError={() => setError("This browser could not play that file. Try MP4 (H.264/AAC) or WebM.") }
                    />
                  ) : (
                    <div className="movie-placeholder"><span>▻</span><strong>Choose a movie file to begin</strong><small>MP4 and WebM work best in Chrome</small></div>
                  )}
                </div>
                {movieFile && (
                  <div className="file-details">
                    <span title={movieFile.name}>{movieFile.name} · {(movieFile.size / (1024 * 1024)).toFixed(0)} MB</span>
                    <span>{formatTime(currentTime)} / {formatTime(duration)}</span>
                  </div>
                )}
                <div className="sync-row">
                  <div className="match-status">
                    {remoteMovie
                      ? matches ? <span className="match">✓ Movie copies match</span> : <span className="mismatch">Movie copy needs checking</span>
                      : peerOnline ? "Partner’s movie not verified yet" : "Join a partner to compare files"}
                    {remoteMovie && !localHash && movieFile && ` · ${movieFile.size === remoteMovie.size ? "same file size" : "different file size"}`}
                  </div>
                  <button className="small-button" onClick={calculateHash} disabled={!movieFile || hashing}>
                    {hashing ? "Checking…" : localHash ? "Recheck SHA-256" : "Compare SHA-256"}
                  </button>
                </div>
              </section>
            </div>

            <aside className="call-sidebar">
              <section className="video-grid">
                <div className="video-tile">
                  <video
                    ref={remoteVideo}
                    autoPlay
                    playsInline
                    onClick={() => void remoteVideo.current?.play().catch(() => setError("Tap the partner video again to enable audio."))}
                  />
                  {(!remoteStream || !remoteStream.getVideoTracks().some((track) => track.enabled && track.readyState === "live")) && (
                    <div className="video-empty">
                      {!peerOnline
                        ? "Partner video appears here"
                        : remoteStream
                          ? "Partner camera is off"
                          : "Partner joined — ask them to tap Enable camera & mic"}
                    </div>
                  )}
                  <span className="video-label">Partner</span>
                </div>
                <div className="video-tile local-tile">
                  <video ref={localCameraVideo} autoPlay muted playsInline />
                  {(!localStream || !cameraOn) && <div className="video-empty">{localStream ? "Your camera is off" : "Your camera preview"}</div>}
                  <span className="video-label">You</span>
                </div>
              </section>
              <div className="call-toolbar card">
                <div className="call-status">
                  <i className={callStatus === "Call connected" ? "good" : ""} />
                  <span>{callStatus}</span>
                </div>
                {!callActive && (
                  <p className="call-instructions">
                    To see and hear each other, both people must enable their camera and mic.
                  </p>
                )}
                <div className="call-buttons">
                  {!callActive ? (
                    <button className="primary" onClick={startCall}>Enable camera &amp; mic</button>
                  ) : (
                    <>
                      <button onClick={() => {
                        const next = !micOn;
                        setMicOn(next);
                        localStreamRef.current?.getAudioTracks().forEach((track) => { track.enabled = next; });
                      }}>{micOn ? "Mute mic" : "Unmute mic"}</button>
                      <button onClick={() => setCameraEnabled(!cameraOn)}>{cameraOn ? "Camera off" : "Camera on"}</button>
                      <button className="danger" onClick={leaveCall}>End call</button>
                    </>
                  )}
                  <label className="quality-control">Video
                    <select value={quality} onChange={(event) => {
                      const next = event.target.value as Quality;
                      setQuality(next);
                      setAutoEnabled(next === "auto");
                      if (next !== "auto") autoQualityRef.current = next;
                    }}>
                      <option value="auto">Auto low-bandwidth</option>
                      <option value="240">240p</option>
                      <option value="180">180p</option>
                      <option value="96">96p</option>
                      <option value="audio">Audio only</option>
                    </select>
                  </label>
                </div>
                <small>{qualityNote} · voice is prioritized</small>
              </div>
            </aside>
          </section>
          {error && <div className="toast error">{error}<button onClick={() => setError("")}>Dismiss</button></div>}
        </>
      )}
      <footer>Playback stays local · WebRTC call is peer-to-peer when network conditions allow</footer>
    </main>
  );
}
