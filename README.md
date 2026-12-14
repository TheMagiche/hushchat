# HushChat — Encrypted Realtime Communication App

HushChat is a browser-first encrypted communication app built with **Rust / WebAssembly**, **@metered-ca/realtime**, **PeerJS**, **WebRTC**, **IndexedDB**, and **Next.js** (with native packaging via **Tauri v2**).

---

## 🚀 Key Features

- **Peer-to-Peer Data & Media:** Encrypted messages, files, and audio/video calls use PeerJS WebRTC data and media connections.
- **Channel-based Rooms:** Metered Realtime handles room presence and exchanges small PeerJS connection introductions; it does not carry chat, file, or media payloads.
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

    subgraph SignalingBroker ["Bootstrap & Signaling"]
        Broker["Metered Realtime presence"]
        PeerBroker["PeerJS signaling"]
    end

    subgraph WebRTCMesh ["Direct WebRTC Mesh"]
        PeerA["Peer A"] <-->|"Encrypted data + WebRTC media"| PeerB["Peer B"]
        PeerA <-->|"Encrypted data + WebRTC media"| PeerC["Peer C"]
        PeerB <-->|"Encrypted data + WebRTC media"| PeerC["Peer C"]
    end

    Core <-->|"Room presence + PeerJS ID bootstrap"| Broker
    Core -.->|"WebRTC signaling only"| PeerBroker
    Core === WebRTCMesh
```

---

## 🔒 Honest Constraints & Threat Model

1. **Signaling & Broker Visibility:** Metered Realtime carries room presence and PeerJS ID introductions only. PeerJS signaling brokers connection setup; encrypted messages/files and calls travel over WebRTC between peers. Signaling services can observe connection metadata but not decrypted chat content.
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

Create `web/.env.local` with a Metered **publishable** Realtime key before starting the app:

```env
NEXT_PUBLIC_METERED_API_KEY=pk_live_...
```

Enable `Send`, `Subscribe`, and `Presence` permissions for the key in the Metered dashboard. The key is used only for room presence and small PeerJS ID bootstrap messages; do not put a Metered secret key in the frontend.

PeerJS uses its public PeerServer by default. To use a self-hosted PeerServer, optionally set `NEXT_PUBLIC_PEER_HOST`, `NEXT_PUBLIC_PEER_PORT`, `NEXT_PUBLIC_PEER_PATH`, and `NEXT_PUBLIC_PEER_SECURE`.

### 3. Build Static Export (and Tauri assets)
```bash
cd web
npm run build
```

---

## 📜 License
MIT OR Apache-2.0
