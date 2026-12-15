# HushChat — Encrypted Realtime Communication App

HushChat is a browser-first encrypted communication app built with **Rust / WebAssembly**, **PeerJS**, **WebRTC**, **IndexedDB**, and **Next.js** (with native packaging via **Tauri v2**).

---

## 🚀 Key Features

- **Peer-to-Peer Data & Media:** Encrypted messages, files, and audio/video calls use PeerJS WebRTC data and media connections.
- **Channel-based Rooms:** PeerJS room anchors coordinate presence and peer introductions; WebRTC connections carry encrypted chat, file, and media traffic directly between peers.
- **Persistent Key-based Contacts & DMs:** Long-term Ed25519 signing keys and X25519 Diffie-Hellman encryption keys with safety number verification and offline outbox queuing in IndexedDB.
- **High-Performance Rust Core:** Cryptography, Triple-DH forward-secret session handshakes, Lamport clocks, message framing, and file chunk encryption handled in a high-security Rust core compiled to WebAssembly.
- **E2E Encrypted Audio/Video Calls:** Peer-to-peer video, audio, and screen sharing in both rooms and DMs with mute indicators and spotlight layouts.
- **Embeddable Web Component:** SDK `<peer-chat>` element for embedding encrypted rooms into any external site or blog.
- **Cross-Platform Tauri v2 Packaging:** Native desktop and mobile application shell sharing the exact same Rust core and Next.js static export frontend.

---

## 📐 Architecture

```mermaid
flowchart TD
    subgraph BrowserDevice ["Browser / Device"]
        UI["Next.js React UI"] --> Store["Zustand Store + IDB"]
        UI --> Core["Chat-Core Engine"]
        Core --> WASM["Rust WASM Core (HushChat-core)"]
        WASM --> Crypto["Ed25519 / X25519 / ChaCha20-Poly1305"]
    end

    PeerBroker["PeerJS Cloud / optional self-hosted PeerServer"]

    subgraph WebRTCMesh ["Direct WebRTC Mesh"]
        PeerA["Peer A"] <-->|"Encrypted data + WebRTC media"| PeerB["Peer B"]
        PeerA <-->|"Encrypted data + WebRTC media"| PeerC["Peer C"]
        PeerB <-->|"Encrypted data + WebRTC media"| PeerC["Peer C"]
    end

    Core <-->|"Room anchor + WebRTC signaling"| PeerBroker
    Core === WebRTCMesh
```

---

## 🔒 Honest Constraints & Threat Model

1. **Signaling & Broker Visibility:** PeerJS room anchors coordinate room presence and connection setup. PeerJS signaling can observe peer IDs and connection metadata, but encrypted messages/files and calls travel over WebRTC between peers.
2. **STUN & TURN:** PeerJS WebRTC can connect directly or use configured TURN relays when required by the network. Relayed traffic may incur costs depending on the TURN provider.
3. **Simultaneous Online Requirement:** In ephemeral rooms, messages exist only while peers are present. DMs queue in an IndexedDB outbox when contacts are offline.
4. **IP Exposure & Privacy:** Direct WebRTC may reveal peer IP addresses; media relayed through TURN does not expose the direct peer connection.

---

## 🛠️ Local Development & Build

### Prerequisites
- **Rust** 1.83+ & `wasm-pack`
- **Node.js** 20+ & `npm`

### 1. Build Rust Core & WASM
```bash
# Run unit & property tests
cargo test --workspace

# Compile WASM bindings
./scripts/build-wasm.sh
```

### 2. Run Web Development Server
```bash
cd web
npm install
npm run dev
```

PeerJS Cloud is used by default; no host configuration is required. To use your own PeerServer instead, a server is provided in `peer-server/`:

```bash
cd peer-server
npm ci
PEER_KEY=peerjs PEER_PATH=/peerjs npm start
```

For production, expose it over TLS (typically through a reverse proxy) and set `PEER_PROXIED=true` if it is behind that proxy. Room anchors use ordinary PeerJS IDs, so peer-list discovery does not need to be enabled.

To override the default server, optionally set `web/.env.local` with its public connection settings (the host must not include a scheme):

```env
NEXT_PUBLIC_PEER_HOST=peer.example.com
NEXT_PUBLIC_PEER_PORT=443
NEXT_PUBLIC_PEER_PATH=/peerjs
NEXT_PUBLIC_PEER_KEY=peerjs
NEXT_PUBLIC_PEER_SECURE=true
```

The same `NEXT_PUBLIC_PEER_*` settings may be added as GitHub Actions repository variables to use a custom server for Pages and Tauri builds. Leave them unset to use PeerJS Cloud. The peer key is public and is included in client code.

### 3. Build Static Export (and Tauri assets)
```bash
cd web
npm run build
```

---

## 📜 License
MIT OR Apache-2.0
