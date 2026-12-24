"""
WebRTC signaling server for a browser DAW, hosted on Modal.

It only introduces peers to each other. Project data and audio never pass
through it; they travel over WebRTC between browsers.

    pip install modal
    modal setup
    modal serve  signaling_server.py                      # temporary dev URL
    modal deploy signaling_server.py --strategy recreate  # permanent URL

Clients connect to  wss://<your-modal-url>/ws

Deploy with --strategy recreate: rooms live in one container's memory, and a
rolling deploy could briefly leave peers of one room on two containers.
Clients reconnect on their own, and established peer connections are unaffected.

Optional settings, read from your shell at deploy time:
    ALLOWED_ORIGINS   comma-separated, e.g. "https://daw.example.com" (default "*")
    TURN_SECRET_NAME  name of a Modal Secret holding TURN_URLS (comma-separated)
                      and TURN_SHARED_SECRET (coturn "use-auth-secret" scheme)

Protocol (one JSON object per text frame)
  client -> server
    {"type":"join","v":1,"room","peerId","key","name"?}   must be first
    {"type":"signal","to","data"}                         data is opaque
    {"type":"ping"}                                       every ~25 s
    {"type":"leave"}
  server -> client
    {"type":"welcome","peerId","resumed","peers","iceServers","maxPeers"}
    {"type":"peer-joined","peer":{"peerId","name"}}
    {"type":"peer-left","peerId"}
    {"type":"signal","from","data"}
    {"type":"pong"}
    {"type":"error","code","message","to"?}
"""

import asyncio
import base64
import hashlib
import hmac
import json
import os
import re
import time
from collections import deque
from contextlib import suppress

import modal

PROTOCOL_VERSION = 1
MAX_PEERS_PER_ROOM = 8          # a full mesh gets expensive beyond this
MAX_CONNECTIONS = 900
MAX_MESSAGE_BYTES = 64 * 1024
JOIN_TIMEOUT_S = 10
IDLE_TIMEOUT_S = 75             # clients ping every 25 s
RESUME_GRACE_S = 20             # a dropped peer keeps its seat this long
SEND_TIMEOUT_S = 10
QUEUE_LIMIT = 256
RATE_BURST = 300                # ICE candidates arrive in bursts
RATE_PER_S = 50
TURN_TTL_S = 24 * 3600

ROOM_RE = re.compile(r"[A-Za-z0-9_-]{16,64}")
PEER_RE = re.compile(r"[A-Za-z0-9_-]{8,64}")
KEY_RE = re.compile(r"[A-Za-z0-9_-]{16,128}")

# Close codes. Clients should NOT auto-reconnect after 4000, 4003, 4009, 4010.
BAD_MESSAGE, JOIN_TIMEOUT, IDLE, FORBIDDEN = 4000, 4001, 4002, 4003
RATE_LIMITED, ROOM_FULL, REPLACED, SLOW = 4008, 4009, 4010, 4011
TRY_LATER = 1013


def ice_servers(peer_id: str) -> list:
    servers = [{"urls": ["stun:stun.cloudflare.com:3478",
                         "stun:stun.l.google.com:19302"]}]
    urls = os.environ.get("TURN_URLS")
    secret = os.environ.get("TURN_SHARED_SECRET")
    if urls and secret:
        # Short-lived credentials, so the shared secret never reaches a browser.
        user = f"{int(time.time()) + TURN_TTL_S}:{peer_id}"
        digest = hmac.new(secret.encode(), user.encode(), hashlib.sha1).digest()
        servers.append({
            "urls": [u.strip() for u in urls.split(",") if u.strip()],
            "username": user,
            "credential": base64.b64encode(digest).decode(),
        })
    return servers


class Connection:
    """One socket. All writes go through a bounded queue, so a slow client
    can never stall anyone else."""

    def __init__(self, ws):
        self.ws = ws
        self.outbox: asyncio.Queue = asyncio.Queue(QUEUE_LIMIT)
        self.closing = False
        self.tokens = float(RATE_BURST)
        self.refilled = time.monotonic()

    def send(self, message: dict) -> None:
        if self.closing:
            return
        try:
            self.outbox.put_nowait(message)
        except asyncio.QueueFull:
            self.close(SLOW)

    def close(self, code: int) -> None:
        if self.closing:
            return
        self.closing = True
        if self.outbox.full():
            self.outbox.get_nowait()
        self.outbox.put_nowait(code)

    def fail(self, code: int, reason: str, message: str) -> None:
        self.send({"type": "error", "code": reason, "message": message})
        self.close(code)

    def allow(self) -> bool:
        now = time.monotonic()
        self.tokens = min(RATE_BURST, self.tokens + (now - self.refilled) * RATE_PER_S)
        self.refilled = now
        self.tokens -= 1
        return self.tokens >= 0

    async def write_loop(self) -> None:
        while True:
            item = await self.outbox.get()
            if isinstance(item, int):
                await asyncio.wait_for(self.ws.close(code=item), SEND_TIMEOUT_S)
                return
            await asyncio.wait_for(self.ws.send_json(item), SEND_TIMEOUT_S)


class Peer:
    def __init__(self, room: str, peer_id: str, key: str, name: str):
        self.room, self.id, self.key, self.name = room, peer_id, key, name
        self.conn: Connection | None = None
        self.pending: deque = deque(maxlen=QUEUE_LIMIT - 1)  # signals held while away
        self.expiry: asyncio.TimerHandle | None = None

    def public(self) -> dict:
        return {"peerId": self.id, "name": self.name}


class Hub:
    """Room state. No method awaits, so each runs atomically on the event loop."""

    def __init__(self):
        self.rooms: dict[str, dict[str, Peer]] = {}
        self.connections = 0

    def broadcast(self, room: str, message: dict, skip: str) -> None:
        for peer in self.rooms.get(room, {}).values():
            if peer.id != skip and peer.conn:
                peer.conn.send(message)

    def join(self, conn: Connection, msg: dict) -> Peer | None:
        room, peer_id, key = msg.get("room"), msg.get("peerId"), msg.get("key")
        valid = (
            msg.get("type") == "join"
            and msg.get("v") == PROTOCOL_VERSION
            and isinstance(room, str) and ROOM_RE.fullmatch(room)
            and isinstance(peer_id, str) and PEER_RE.fullmatch(peer_id)
            and isinstance(key, str) and KEY_RE.fullmatch(key)
        )
        if not valid:
            conn.fail(BAD_MESSAGE, "bad_join", "Invalid join message")
            return None

        name = msg.get("name")
        name = name.strip()[:40] if isinstance(name, str) else ""
        members = self.rooms.get(room, {})
        peer = members.get(peer_id)
        resumed = peer is not None

        if peer:
            if not hmac.compare_digest(peer.key, key):
                conn.fail(FORBIDDEN, "forbidden", "Peer ID is in use")
                return None
            if peer.expiry:
                peer.expiry.cancel()
                peer.expiry = None
            if peer.conn:
                peer.conn.close(REPLACED)
        else:
            if len(members) >= MAX_PEERS_PER_ROOM:
                conn.fail(ROOM_FULL, "room_full", "This session is full")
                return None
            peer = Peer(room, peer_id, key, name)
            self.rooms.setdefault(room, {})[peer_id] = peer

        peer.conn = conn
        conn.send({
            "type": "welcome",
            "peerId": peer_id,
            "resumed": resumed,
            "peers": [p.public() for p in self.rooms[room].values() if p.id != peer_id],
            "iceServers": ice_servers(peer_id),
            "maxPeers": MAX_PEERS_PER_ROOM,
        })
        while peer.pending:
            conn.send(peer.pending.popleft())
        if not resumed:
            self.broadcast(room, {"type": "peer-joined", "peer": peer.public()}, peer_id)
        return peer

    def relay(self, sender: Peer, msg: dict) -> None:
        to, data = msg.get("to"), msg.get("data")
        if not isinstance(to, str) or data is None or to == sender.id:
            sender.conn.fail(BAD_MESSAGE, "bad_signal", "Invalid signal message")
            return
        target = self.rooms.get(sender.room, {}).get(to)  # never crosses rooms
        if not target:
            sender.conn.send({"type": "error", "code": "peer_unavailable",
                              "message": "No such peer", "to": to})
            return
        out = {"type": "signal", "from": sender.id, "data": data}
        if target.conn:
            target.conn.send(out)
        else:
            target.pending.append(out)

    def remove(self, peer: Peer) -> None:
        members = self.rooms.get(peer.room)
        if not members or members.get(peer.id) is not peer:
            return
        if peer.expiry:
            peer.expiry.cancel()
        del members[peer.id]
        if members:
            self.broadcast(peer.room, {"type": "peer-left", "peerId": peer.id}, peer.id)
        else:
            del self.rooms[peer.room]

    def disconnected(self, peer: Peer, conn: Connection) -> None:
        if peer.conn is not conn:
            return  # already replaced by a newer socket
        peer.conn = None
        if self.rooms.get(peer.room, {}).get(peer.id) is peer:
            loop = asyncio.get_running_loop()
            peer.expiry = loop.call_later(RESUME_GRACE_S, self.remove, peer)


async def read_loop(hub: Hub, conn: Connection, session: dict) -> None:
    ws = conn.ws
    while not conn.closing:
        joined = session.get("peer")
        try:
            frame = await asyncio.wait_for(
                ws.receive(), IDLE_TIMEOUT_S if joined else JOIN_TIMEOUT_S)
        except asyncio.TimeoutError:
            conn.close(IDLE if joined else JOIN_TIMEOUT)
            return
        if frame["type"] == "websocket.disconnect":
            return
        if not conn.allow():
            conn.fail(RATE_LIMITED, "rate_limited", "Too many messages")
            return
        text = frame.get("text")
        try:
            if text is None or len(text.encode()) > MAX_MESSAGE_BYTES:
                raise ValueError
            msg = json.loads(text)
            if not isinstance(msg, dict):
                raise ValueError
        except (ValueError, RecursionError):
            conn.fail(BAD_MESSAGE, "bad_message", "Expected a small JSON object")
            return

        if not joined:
            session["peer"] = hub.join(conn, msg)
        elif msg.get("type") == "signal":
            hub.relay(joined, msg)
        elif msg.get("type") == "ping":
            conn.send({"type": "pong"})
        elif msg.get("type") == "leave":
            hub.remove(joined)
            conn.close(1000)
        # Unknown types are ignored so newer clients keep working.


def create_app():
    from fastapi import FastAPI, WebSocket

    web = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    hub = Hub()
    web.state.hub = hub
    allowed = {o.strip().rstrip("/")
               for o in os.environ.get("ALLOWED_ORIGINS", "*").split(",") if o.strip()}

    @web.get("/health")
    async def health():
        return {"ok": True, "rooms": len(hub.rooms), "connections": hub.connections}

    @web.websocket("/ws")
    async def signaling(ws: WebSocket):
        await ws.accept()  # accept first so the browser can read the close code
        if "*" not in allowed and ws.headers.get("origin", "") not in allowed:
            await ws.close(code=FORBIDDEN)
            return
        if hub.connections >= MAX_CONNECTIONS:
            await ws.close(code=TRY_LATER)
            return

        hub.connections += 1
        conn = Connection(ws)
        session: dict = {}
        writer = asyncio.create_task(conn.write_loop())
        reader = asyncio.create_task(read_loop(hub, conn, session))
        try:
            await asyncio.wait({reader, writer}, return_when=asyncio.FIRST_COMPLETED)
            conn.close(1000)  # no-op if a close code is already queued
            with suppress(Exception):
                await asyncio.wait_for(asyncio.shield(writer), SEND_TIMEOUT_S)
        finally:
            reader.cancel()
            writer.cancel()
            await asyncio.gather(reader, writer, return_exceptions=True)
            hub.connections -= 1
            if session.get("peer"):
                hub.disconnected(session["peer"], conn)

    return web


# ---------------------------------------------------------------- Modal wiring

_env = {
    "ALLOWED_ORIGINS": os.environ.get("ALLOWED_ORIGINS", "*"),
    "TURN_SECRET_NAME": os.environ.get("TURN_SECRET_NAME", ""),
}
image = (
    modal.Image.debian_slim(python_version="3.12")
    .pip_install("fastapi[standard]")
    .env(_env)
)
app = modal.App("daw-signaling", image=image)


@app.function(
    max_containers=1,       # required: every peer must see the same room state
    min_containers=0,       # scale to zero; set to 1 to avoid cold starts
    scaledown_window=300,
    timeout=24 * 3600,      # longest a single WebSocket can live
    secrets=([modal.Secret.from_name(_env["TURN_SECRET_NAME"])]
             if _env["TURN_SECRET_NAME"] else []),
)
@modal.concurrent(max_inputs=1000)  # each open socket occupies one input
@modal.asgi_app()
def signaling():
    return create_app()
