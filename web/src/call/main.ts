// OrbitX web call room — orbitx-call-v1
// Joins a LiveKit group call opened from the OrbitX mobile app.
// Contract: /call#room=<livekitRoom>&token=<livekitJwt>&name=<displayName>&video=1
// The token is read ONLY from the URL fragment and sent ONLY to LiveKit's wss endpoint.

import {
  Room,
  RoomEvent,
  Track,
  Participant,
  RemoteParticipant,
  LocalParticipant,
  TrackPublication,
  RemoteTrackPublication,
  ConnectionState,
} from "livekit-client";

const LIVEKIT_URL = "wss://new-7unnd5e1.livekit.cloud";

type CallParams = {
  room: string;
  token: string;
  name: string;
  video: boolean;
};

const $ = (id: string) => document.getElementById(id) as HTMLElement;

const grid = $("grid");
const toast = $("toast");
const statusPill = $("statusPill");
const roomLabel = $("roomLabel");
const controlsBar = $("controlsBar");
const micBtn = $("micBtn") as HTMLButtonElement;
const camBtn = $("camBtn") as HTMLButtonElement;
const flipBtn = $("flipBtn") as HTMLButtonElement;
const leaveBtn = $("leaveBtn") as HTMLButtonElement;
const micLabel = $("micLabel");
const camLabel = $("camLabel");

const states = ["landingState", "connectingState", "errorState", "permState", "endedState"];

function showState(id: string | null) {
  for (const s of states) $(s).classList.toggle("hidden", s !== id);
  const inCall = id === null;
  grid.classList.toggle("hidden", !inCall);
  controlsBar.classList.toggle("hidden", !inCall);
}

function setStatus(text: string, live = false) {
  statusPill.textContent = text;
  statusPill.classList.toggle("live", live);
}

let toastTimer: number | undefined;
function showToast(text: string) {
  toast.textContent = text;
  toast.classList.remove("hidden");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toast.classList.add("hidden"), 3500);
}

function parseFragment(): CallParams | null {
  const hash = window.location.hash.replace(/^#/, "");
  if (!hash) return null;
  const params = new URLSearchParams(hash);
  const room = params.get("room")?.trim() ?? "";
  const token = params.get("token")?.trim() ?? "";
  if (!room || !token) return null;
  return {
    room,
    token,
    name: params.get("name")?.trim() || "OrbitX user",
    video: params.get("video") === "1",
  };
}

let room: Room | null = null;
let callParams: CallParams | null = null;
let micOn = true;
let camOn = false;
let facing: "user" | "environment" = "user";
let leaving = false;

function tileId(identity: string) {
  return `tile-${identity.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
}

function initial(name: string) {
  const c = name.trim().charAt(0).toUpperCase();
  return c || "?";
}

function ensureTile(p: Participant, isLocal: boolean): HTMLElement {
  const id = tileId(p.identity);
  let tile = document.getElementById(id);
  if (!tile) {
    tile = document.createElement("div");
    tile.id = id;
    tile.className = "tile";
    tile.innerHTML = `
      <div class="avatar">${initial(p.name || p.identity)}</div>
      <div class="label"></div>
      <div class="mic-off hidden">MUTED</div>`;
    grid.appendChild(tile);
  }
  const label = tile.querySelector(".label") as HTMLElement;
  const display = isLocal && callParams?.name ? callParams.name : p.name || p.identity;
  label.textContent = `${display}${isLocal ? " (you)" : ""}`;
  layoutGrid();
  return tile;
}

function removeTile(identity: string) {
  document.getElementById(tileId(identity))?.remove();
  layoutGrid();
}

function layoutGrid() {
  const n = grid.children.length;
  grid.className = n <= 1 ? "" : n === 2 ? "n2" : n <= 4 ? "n4" : n <= 6 ? "n6" : "n7plus";
  if (room) {
    const total = room.remoteParticipants.size + 1;
    setStatus(`Live · ${total} in call`, true);
  }
}

function attachVideo(p: Participant, pub: TrackPublication, isLocal: boolean) {
  const tile = ensureTile(p, isLocal);
  tile.querySelectorAll("video").forEach((v) => v.remove());
  const track = pub.track;
  if (!track) return;
  const el = track.attach() as HTMLVideoElement;
  el.autoplay = true;
  el.playsInline = true;
  el.muted = isLocal;
  if (isLocal && facing === "user") el.style.transform = "scaleX(-1)";
  tile.insertBefore(el, tile.firstChild);
  const avatar = tile.querySelector(".avatar") as HTMLElement | null;
  if (avatar) avatar.classList.add("hidden");
}

function detachVideo(p: Participant) {
  const tile = document.getElementById(tileId(p.identity));
  if (!tile) return;
  tile.querySelectorAll("video").forEach((v) => v.remove());
  const avatar = tile.querySelector(".avatar") as HTMLElement | null;
  if (avatar) avatar.classList.remove("hidden");
}

function attachAudio(pub: RemoteTrackPublication) {
  const track = pub.track;
  if (!track) return;
  const el = track.attach() as HTMLAudioElement;
  el.autoplay = true;
  el.style.display = "none";
  document.body.appendChild(el);
}

function updateTile(p: Participant, isLocal: boolean) {
  const tile = document.getElementById(tileId(p.identity));
  if (!tile) return;
  tile.classList.toggle("speaking", p.isSpeaking);
  const micPub = p.getTrackPublication(Track.Source.Microphone);
  const muted = !micPub || micPub.isMuted;
  const badge = tile.querySelector(".mic-off") as HTMLElement | null;
  if (badge) badge.classList.toggle("hidden", !muted);
  const camPub = p.getTrackPublication(Track.Source.Camera);
  if (camPub?.track && !camPub.isMuted) {
    if (!tile.querySelector("video")) attachVideo(p, camPub, isLocal);
  } else {
    detachVideo(p);
  }
}

function refreshAllTiles() {
  if (!room) return;
  ensureTile(room.localParticipant, true);
  updateTile(room.localParticipant, true);
  room.remoteParticipants.forEach((p) => {
    ensureTile(p, false);
    updateTile(p, false);
  });
  layoutGrid();
}

function wireParticipant(p: Participant, isLocal: boolean) {
  p.on("trackMuted", () => updateTile(p, isLocal));
  p.on("trackUnmuted", () => updateTile(p, isLocal));
  p.on("isSpeakingChanged", () => updateTile(p, isLocal));
  if (!isLocal) {
    const rp = p as RemoteParticipant;
    rp.on("trackSubscribed", (track, pub) => {
      if (track.kind === Track.Kind.Video) attachVideo(rp, pub, false);
      if (track.kind === Track.Kind.Audio) attachAudio(pub);
      updateTile(rp, false);
    });
    rp.on("trackUnsubscribed", (track) => {
      track.detach().forEach((el) => el.remove());
      updateTile(rp, false);
    });
  }
}

function isPermissionError(err: unknown): boolean {
  const e = err as { name?: string; message?: string };
  const text = `${e?.name ?? ""} ${e?.message ?? ""}`.toLowerCase();
  return (
    text.includes("notallowed") ||
    text.includes("permission") ||
    text.includes("denied") ||
    text.includes("notreadable")
  );
}

function showError(title: string, text: string) {
  $("errorTitle").textContent = title;
  $("errorText").textContent = text;
  setStatus("Not connected");
  showState("errorState");
}

async function publishMedia() {
  if (!room || !callParams) return;
  try {
    await room.localParticipant.setMicrophoneEnabled(true);
    micOn = true;
  } catch (err) {
    if (isPermissionError(err)) {
      showState("permState");
      setStatus("Mic blocked");
      return;
    }
    showToast("Microphone couldn't start — you're in the call muted.");
    micOn = false;
  }
  if (callParams.video) {
    try {
      await room.localParticipant.setCameraEnabled(true, { facingMode: facing });
      camOn = true;
    } catch (err) {
      if (isPermissionError(err)) {
        showState("permState");
        setStatus("Camera blocked");
        return;
      }
      showToast("Camera couldn't start — continuing with audio.");
      camOn = false;
    }
  }
  syncControls();
  refreshAllTiles();
}

function syncControls() {
  micBtn.classList.toggle("off", !micOn);
  micLabel.textContent = micOn ? "MUTE" : "UNMUTE";
  camBtn.classList.toggle("off", !camOn);
  camLabel.textContent = camOn ? "CAMERA" : "CAM ON";
  flipBtn.disabled = !camOn;
}

async function connect() {
  if (!callParams) return;
  leaving = false;
  showState("connectingState");
  setStatus("Connecting…");
  $("connectingText").textContent = `Joining as ${callParams.name}.`;
  roomLabel.textContent = callParams.video ? "Group video call" : "Group audio call";

  room = new Room({ adaptiveStream: true, dynacast: true });

  room.on(RoomEvent.ParticipantConnected, (p) => {
    wireParticipant(p, false);
    ensureTile(p, false);
    showToast(`${p.name || p.identity} joined`);
  });
  room.on(RoomEvent.ParticipantDisconnected, (p) => {
    removeTile(p.identity);
    showToast(`${p.name || p.identity} left`);
  });
  room.on(RoomEvent.ActiveSpeakersChanged, () => refreshAllTiles());
  room.on(RoomEvent.LocalTrackPublished, () => refreshAllTiles());
  room.on(RoomEvent.LocalTrackUnpublished, () => refreshAllTiles());
  room.on(RoomEvent.ConnectionStateChanged, (state) => {
    if (state === ConnectionState.Reconnecting) setStatus("Reconnecting…");
    if (state === ConnectionState.Connected) layoutGrid();
  });
  room.on(RoomEvent.Disconnected, () => {
    if (leaving) {
      setStatus("Call ended");
      showState("endedState");
    } else {
      showError("Disconnected", "The call connection dropped. Check your internet and retry.");
    }
  });

  wireParticipant(room.localParticipant, true);

  try {
    await room.connect(LIVEKIT_URL, callParams.token, { autoSubscribe: true });
  } catch (firstErr) {
    // One automatic retry — transient signaling drops shouldn't dead-end the join.
    try {
      await new Promise((r) => setTimeout(r, 1500));
      await room.connect(LIVEKIT_URL, callParams.token, { autoSubscribe: true });
    } catch (err) {
      console.error("OrbitX call connect failed", firstErr, err);
      showError(
        "Couldn't join the call",
        "The call link may have expired, or the connection failed. Go back to the OrbitX app and tap Join again for a fresh link, or retry here.",
      );
      return;
    }
  }

  showState(null);
  setStatus("Live · 1 in call", true);
  refreshAllTiles();
  await publishMedia();
  if (room && room.remoteParticipants.size === 0) {
    showToast("You're in — waiting for others to join.");
  }
}

async function leave() {
  leaving = true;
  try {
    await room?.disconnect();
  } catch {
    /* already gone */
  }
  room = null;
  grid.innerHTML = "";
  setStatus("Call ended");
  showState("endedState");
}

micBtn.addEventListener("click", async () => {
  if (!room) return;
  try {
    micOn = !micOn;
    await room.localParticipant.setMicrophoneEnabled(micOn);
  } catch (err) {
    micOn = !micOn;
    if (isPermissionError(err)) showState("permState");
    else showToast("Microphone toggle failed.");
  }
  syncControls();
  refreshAllTiles();
});

camBtn.addEventListener("click", async () => {
  if (!room) return;
  try {
    camOn = !camOn;
    await room.localParticipant.setCameraEnabled(camOn, { facingMode: facing });
  } catch (err) {
    camOn = !camOn;
    if (isPermissionError(err)) showState("permState");
    else showToast("Camera toggle failed.");
  }
  syncControls();
  refreshAllTiles();
});

flipBtn.addEventListener("click", async () => {
  if (!room || !camOn) return;
  facing = facing === "user" ? "environment" : "user";
  const pub = room.localParticipant.getTrackPublication(Track.Source.Camera);
  const track = pub?.track;
  try {
    if (track && "restartTrack" in track) {
      await (track as unknown as { restartTrack: (o: object) => Promise<void> }).restartTrack({
        facingMode: facing,
      });
    } else {
      await room.localParticipant.setCameraEnabled(false);
      await room.localParticipant.setCameraEnabled(true, { facingMode: facing });
    }
  } catch {
    showToast("Couldn't flip the camera on this device.");
  }
  refreshAllTiles();
});

leaveBtn.addEventListener("click", () => void leave());
$("retryBtn").addEventListener("click", () => void connect());
$("permRetryBtn").addEventListener("click", () => {
  if (room && room.state === ConnectionState.Connected) {
    showState(null);
    void publishMedia();
  } else {
    void connect();
  }
});
$("rejoinBtn").addEventListener("click", () => void connect());

function boot() {
  callParams = parseFragment();
  if (!callParams) {
    setStatus("Not connected");
    showState("landingState");
    return;
  }
  void connect();
}

window.addEventListener("hashchange", () => {
  if (!room) boot();
});

boot();
