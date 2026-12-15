import type Peer from 'peerjs';
import type { DataConnection, MediaConnection } from 'peerjs';
import { WasmSession, WasmIdentity } from '../wasm/pkg/peerchat_wasm';
import { useChatStore, PeerItem } from '../state/store';
import { MessageRecord } from '../db/schema';

export interface TransportEvents {
  onMessage?: (msg: MessageRecord) => void;
  onPeerJoin?: (peer: PeerItem) => void;
  onPeerLeave?: (userId: string) => void;
  onTyping?: (userId: string, isTyping: boolean) => void;
  onStream?: (peerId: string, stream: MediaStream) => void;
  onStreamRemoved?: (peerId: string, stream: MediaStream) => void;
  onIncomingCall?: (callerPeerId: string, callerUserId?: string, callerName?: string) => void;
  onCallEnded?: () => void;
}

interface ConnectionEntry {
  conn: DataConnection;
  session?: WasmSession;
  userId?: string;
  name?: string;
}

interface AnchorMember {
  peerId: string;
  userId: string;
  name: string;
}

function toUint8Array(val: any): Uint8Array {
  if (!val) return new Uint8Array(0);
  if (val instanceof Uint8Array) return val;
  if (val instanceof ArrayBuffer) return new Uint8Array(val);
  if (ArrayBuffer.isView(val)) return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
  if (Array.isArray(val)) return new Uint8Array(val);
  if (typeof val === 'object') return new Uint8Array(Object.values(val));
  return new Uint8Array(0);
}

function hashChannelId(id: string): string {
  let h1 = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h1 ^= id.charCodeAt(i);
    h1 = Math.imul(h1, 0x01000193);
  }
  let h2 = 0x84222325;
  for (let i = 0; i < id.length; i++) {
    h2 ^= (id.charCodeAt(i) * 31);
    h2 = Math.imul(h2, 0x01000193);
  }
  const part1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const part2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `${part1}${part2}`;
}

function peerOptions() {
  return {
    key: process.env.NEXT_PUBLIC_PEER_KEY?.trim() || 'peerjs',
    host: process.env.NEXT_PUBLIC_PEER_HOST || '0.peerjs.com',
    port: Number(process.env.NEXT_PUBLIC_PEER_PORT) || 443,
    path: process.env.NEXT_PUBLIC_PEER_PATH || '/',
    secure: process.env.NEXT_PUBLIC_PEER_SECURE !== 'false',
    config: {
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:global.stun.twilio.com:3478' },
      ],
    },
  };
}

export class MeshTransport {
  private peer: Peer | null = null;
  private peerConstructor: typeof Peer | null = null;
  private anchorPeer: Peer | null = null;
  private anchorConn: DataConnection | null = null;
  private anchorMembers: Map<string, AnchorMember> = new Map();
  private anchorConns: Set<DataConnection> = new Set();
  private currentAnchorId: string | null = null;
  private isAnchor = false;
  private connections: Map<string, ConnectionEntry> = new Map();
  private calls: Map<string, MediaConnection> = new Map();
  private pendingIncomingCalls: Map<string, MediaConnection> = new Map();
  private pendingAcceptStreams: Map<string, MediaStream> = new Map();
  private remoteStreams: Map<string, MediaStream> = new Map();
  private pendingCallInvites: Set<string> = new Set();
  private chunkedIncoming: Map<string, { chunks: Uint8Array[]; received: number; total: number }> = new Map();
  private roomKeyBytes: Uint8Array | null = null;
  private lamportClock = 0;
  private localCallStream: MediaStream | null = null;
  private isDestroyed = false;

  constructor(
    private wasmIdentity: WasmIdentity,
    private profileName: string,
    private events: TransportEvents
  ) {}

  public async init(peerjsId: string): Promise<void> {
    if (typeof window === 'undefined') return;

    const PeerConstructor = (await import('peerjs')).default;
    if (this.isDestroyed) return;
    this.peerConstructor = PeerConstructor;
    const peer = new PeerConstructor(peerjsId, peerOptions());
    this.peer = peer;

    await new Promise<void>((resolve, reject) => {
      let isOpen = false;
      let isSettled = false;
      peer.on('open', () => {
        if (isSettled) return;
        isOpen = true;
        isSettled = true;
        resolve();
      });
      peer.on('error', (error) => {
        console.error('PeerJS connection error:', error);
        if (!isOpen && !this.isDestroyed && !isSettled) {
          isSettled = true;
          reject(error);
        }
      });
      peer.on('close', () => {
        if (!isOpen && !this.isDestroyed && !isSettled) {
          isSettled = true;
          reject(new Error('PeerJS closed before connecting.'));
        }
      });
    });

    if (this.isDestroyed) {
      peer.destroy();
      return;
    }
    this.setupIncomingHandlers();
  }

  public async joinRoom(roomId: string, secret?: string) {
    if (this.isDestroyed) return;
    this.currentAnchorId = roomId.startsWith('dm-')
      ? `pcr-dm-${hashChannelId(roomId)}`
      : `pcr-${roomId.toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 24)}`;
    if (secret) {
      const wasm = useChatStore.getState().wasm;
      if (wasm) {
        try {
          this.roomKeyBytes = new Uint8Array(wasm.roomKeyFromSecret(secret));
        } catch (e) {
          console.warn('Failed to derive room key from secret:', e);
        }
      }
    }

    if (!this.peer || !this.currentAnchorId) throw new Error('PeerJS transport has not been initialized.');
    await this.tryClaimAnchor(this.currentAnchorId);
  }

  private setupIncomingHandlers() {
    if (!this.peer) return;
    this.peer.on('connection', (connection) => this.handleIncomingConnection(connection));
    this.peer.on('call', (call) => this.handleIncomingCall(call));
  }

  private async tryClaimAnchor(anchorId: string): Promise<void> {
    if (this.isDestroyed || !this.peer || !this.peerConstructor) return;

    const anchor = new this.peerConstructor(anchorId, peerOptions());
    anchor.on('open', () => {
      if (this.isDestroyed) {
        anchor.destroy();
        return;
      }
      this.isAnchor = true;
      this.anchorPeer = anchor;
      if (this.peer) {
        this.anchorMembers.set(this.peer.id, {
          peerId: this.peer.id,
          userId: this.wasmIdentity.userId(),
          name: this.profileName,
        });
      }
      this.setupAnchorHandlers(anchor);
    });
    anchor.on('error', (error) => {
      console.warn('PeerJS room anchor error; joining existing room anchor:', error);
      if (this.isDestroyed) return;
      this.isAnchor = false;
      this.connectToAnchor(anchorId);
    });
  }

  private setupAnchorHandlers(anchor: Peer) {
    anchor.on('connection', (connection) => {
      this.anchorConns.add(connection);
      connection.on('data', (rawData) => {
        if (typeof rawData !== 'object' || rawData === null) return;
        const data = rawData as { type?: string; peerId?: string; userId?: string; name?: string };
        if (data.type !== 'RoomJoin' || !data.peerId) return;

        void connection.send({
          type: 'RoomMembers',
          members: Array.from(this.anchorMembers.values()),
        });

        const member: AnchorMember = {
          peerId: data.peerId,
          userId: data.userId || `Peer-${data.peerId.slice(-4)}`,
          name: data.name || `Peer-${data.peerId.slice(-4)}`,
        };
        for (const existing of this.anchorConns) {
          if (existing !== connection && existing.open) {
            void existing.send({ type: 'RoomMemberJoined', member });
          }
        }
        this.anchorMembers.set(member.peerId, member);
        if (this.peer && member.peerId !== this.peer.id) {
          this.connectToPeer(member.peerId, member.name);
        }
      });

      connection.on('close', () => {
        this.anchorConns.delete(connection);
        const peerId = connection.peer;
        if (!peerId || !this.anchorMembers.delete(peerId)) return;
        for (const existing of this.anchorConns) {
          if (existing.open) void existing.send({ type: 'RoomMemberLeft', peerId });
        }
      });
    });
  }

  private connectToAnchor(anchorId: string) {
    if (!this.peer || this.isDestroyed) return;

    const connection = this.peer.connect(anchorId, { reliable: true });
    this.anchorConn = connection;
    connection.on('open', () => {
      void connection.send({
        type: 'RoomJoin',
        peerId: this.peer?.id,
        userId: this.wasmIdentity.userId(),
        name: this.profileName,
      });
    });
    connection.on('data', (rawData) => {
      if (typeof rawData !== 'object' || rawData === null) return;
      const data = rawData as {
        type?: string;
        members?: AnchorMember[];
        member?: AnchorMember;
      };
      if (data.type === 'RoomMembers' && Array.isArray(data.members)) {
        for (const member of data.members) {
          if (member.peerId && member.peerId !== this.peer?.id) {
            this.connectToPeer(member.peerId, member.name);
          }
        }
      } else if (data.type === 'RoomMemberJoined' && data.member?.peerId && data.member.peerId !== this.peer?.id) {
        this.connectToPeer(data.member.peerId, data.member.name);
      }
    });
    connection.on('error', (error) => {
      console.warn('PeerJS room anchor connection error:', error);
    });
    connection.on('close', () => {
      if (this.anchorConn === connection) this.anchorConn = null;
      if (!this.isDestroyed && this.currentAnchorId === anchorId) {
        window.setTimeout(() => {
          if (!this.isDestroyed && this.currentAnchorId === anchorId) {
            void this.tryClaimAnchor(anchorId);
          }
        }, 1200);
      }
    });
  }

  private connectToPeer(peerId: string, expectedName?: string) {
    if (!this.peer || this.isDestroyed || !peerId || peerId === this.peer.id) return;
    if (this.connections.has(peerId) || this.peer.id < peerId) return;
    const connection = this.peer.connect(peerId, {
      reliable: true,
      serialization: 'binary',
      metadata: { name: expectedName },
    });
    this.registerConnection(connection, true, expectedName);
  }

  private handleIncomingConnection(connection: DataConnection) {
    const remotePeerId = connection.peer;
    const existing = this.connections.get(remotePeerId);
    if (existing?.conn.open) {
      connection.close();
      return;
    }
    if (this.peer?.id && this.peer.id > remotePeerId) {
      connection.close();
      return;
    }
    existing?.conn.close();
    this.registerConnection(connection, false, connection.metadata?.name);
  }

  private registerConnection(connection: DataConnection, isInitiator: boolean, expectedName?: string) {
    const peerId = connection.peer;
    this.connections.set(peerId, {
      conn: connection,
      name: expectedName,
    });

    connection.on('open', () => {
      if (isInitiator) this.initiateHandshake(peerId);
    });
    connection.on('data', (data) => this.handleIncomingData(peerId, data));
    connection.on('close', () => this.handlePeerDisconnect(peerId, connection));
    connection.on('error', (error) => {
      console.warn('PeerJS data connection error:', error);
      this.handlePeerDisconnect(peerId, connection);
    });
  }

  private initiateHandshake(peerId: string) {
    const wasm = useChatStore.getState().wasm;
    const connection = this.connections.get(peerId)?.conn;
    if (!wasm || !connection?.open || this.connections.get(peerId)?.session) return;
    try {
      const initRes = wasm.WasmSession.initiateHandshake(
        this.wasmIdentity,
        this.roomKeyBytes || undefined
      ) as { hello: unknown; statePtr: number };

      this.sendPeerData(peerId, {
        type: 'Hello',
        hello: initRes.hello,
        statePtr: initRes.statePtr,
        profile: { name: this.profileName },
      });
    } catch (err) {
      console.warn('Failed to initiate handshake with peer:', err);
    }
  }

  private handleIncomingCall(call: MediaConnection) {
    const peerId = call.peer;
    this.calls.set(peerId, call);
    call.on('stream', (stream) => {
      this.remoteStreams.set(peerId, stream);
      this.events.onStream?.(peerId, stream);
    });
    call.on('close', () => {
      this.calls.delete(peerId);
      this.pendingIncomingCalls.delete(peerId);
      this.pendingAcceptStreams.delete(peerId);
      const stream = this.remoteStreams.get(peerId);
      if (stream) {
        this.remoteStreams.delete(peerId);
        this.events.onStreamRemoved?.(peerId, stream);
      }
    });

    const localStream = useChatStore.getState().localStream;
    const acceptStream = this.pendingAcceptStreams.get(peerId) ||
      (useChatStore.getState().callActive ? localStream : null);
    if (acceptStream) {
      call.answer(acceptStream);
      this.pendingAcceptStreams.delete(peerId);
    } else {
      this.pendingIncomingCalls.set(peerId, call);
    }
  }

  private handleIncomingData(senderPeerId: string, rawData: unknown) {
    if (typeof rawData !== 'object' || rawData === null) return;
    const data = rawData as {
      type?: string;
      hello?: unknown;
      statePtr?: number;
      origStatePtr?: number;
      profile?: { name?: string };
      ciphertext?: number[] | Uint8Array;
      transferId?: string;
      index?: number;
      total?: number;
      data?: number[] | Uint8Array;
      callerUserId?: string;
      callerName?: string;
      callerPeerId?: string;
    };

    const wasm = useChatStore.getState().wasm;
    if (!wasm) return;

    if (data.type === 'CallOffer') {
      const connObj = this.connections.get(senderPeerId);
      if (!connObj?.session) return;
      const callerName = connObj.name || data.callerName || `Peer-${senderPeerId.slice(-4)}`;
      const callerUserId = connObj.userId || data.callerUserId;
      this.pendingCallInvites.add(senderPeerId);
      if (useChatStore.getState().callActive && this.localCallStream) {
        const incomingCall = this.pendingIncomingCalls.get(senderPeerId);
        if (incomingCall) {
          incomingCall.answer(this.localCallStream);
          this.pendingIncomingCalls.delete(senderPeerId);
        } else {
          this.pendingAcceptStreams.set(senderPeerId, this.localCallStream);
        }
        this.pendingCallInvites.delete(senderPeerId);
        this.sendPeerData(senderPeerId, {
          type: 'CallAccept',
          callerUserId: this.wasmIdentity.userId(),
          callerName: this.profileName,
        });
      } else if (!useChatStore.getState().callActive) {
        this.events.onIncomingCall?.(senderPeerId, callerUserId, callerName);
      }
      return;
    }

    if (data.type === 'CallAccept') {
      this.pendingCallInvites.delete(senderPeerId);
      return;
    }

    if (data.type === 'CallEnd') {
      if (!this.connections.get(senderPeerId)?.session) return;
      this.pendingCallInvites.delete(senderPeerId);
      this.calls.get(senderPeerId)?.close();
      this.calls.delete(senderPeerId);
      this.pendingIncomingCalls.delete(senderPeerId);
      this.removeRemoteStream(senderPeerId);
      this.events.onCallEnded?.();
      return;
    }

    if (data.type === 'Hello' && data.hello) {
      if (data.statePtr !== undefined) {
        try {
          const existing = this.connections.get(senderPeerId);
          if (!existing) return;
          const resp = wasm.WasmSession.respondHandshake(
            this.wasmIdentity,
            data.hello,
            this.roomKeyBytes || undefined
          ) as { hello: unknown; sessionPtr: number };

          const session = wasm.WasmSession.fromPointer(resp.sessionPtr);
          const remoteUserId = session.remoteUserId();
          const remoteName = data.profile?.name || `Peer-${remoteUserId.slice(-4)}`;
          const remoteEdPub = new Uint8Array(session.remoteEdPub());

          this.connections.set(senderPeerId, {
            ...existing,
            session,
            userId: remoteUserId,
            name: remoteName,
          });

          this.sendPeerData(senderPeerId, {
            type: 'HelloReply',
            hello: resp.hello,
            origStatePtr: data.statePtr,
            profile: { name: this.profileName },
          });

          useChatStore.getState().updateContactProfile(remoteUserId, remoteName, remoteEdPub);

          const peerItem: PeerItem = {
            userId: remoteUserId,
            peerjsId: senderPeerId,
            name: remoteName,
            ed25519Pub: remoteEdPub,
            isAnchor: false,
          };
          this.events.onPeerJoin?.(peerItem);
        } catch (err) {
          console.warn('Responder handshake verification failed:', err);
        }
      }
      return;
    }

    if (data.type === 'HelloReply' && data.hello && data.origStatePtr !== undefined) {
      const connObj = this.connections.get(senderPeerId);
      if (!connObj) return;

      try {
        const session = wasm.WasmSession.completeHandshake(
          this.wasmIdentity,
          data.origStatePtr,
          data.hello,
          this.roomKeyBytes || undefined
        );

        const remoteUserId = session.remoteUserId();
        const remoteName = data.profile?.name || connObj.name || `Peer-${remoteUserId.slice(-4)}`;
        const remoteEdPub = new Uint8Array(session.remoteEdPub());

        this.connections.set(senderPeerId, {
          ...connObj,
          session,
          userId: remoteUserId,
          name: remoteName,
        });

        useChatStore.getState().updateContactProfile(remoteUserId, remoteName, remoteEdPub);

        const peerItem: PeerItem = {
          userId: remoteUserId,
          peerjsId: senderPeerId,
          name: remoteName,
          ed25519Pub: remoteEdPub,
          isAnchor: false,
        };
        this.events.onPeerJoin?.(peerItem);
      } catch (err) {
        console.warn('Initiator handshake completion failed:', err);
      }
      return;
    }

    if (data.type === 'SealedChunk' && data.transferId && data.data && data.total !== undefined && data.index !== undefined) {
      const { transferId, index, total, data: chunkData } = data;
      const chunkBytes = toUint8Array(chunkData);
      let entry = this.chunkedIncoming.get(transferId);
      if (!entry) {
        entry = { chunks: new Array(total), received: 0, total };
        this.chunkedIncoming.set(transferId, entry);
        setTimeout(() => {
          if (this.chunkedIncoming.has(transferId)) {
            this.chunkedIncoming.delete(transferId);
          }
        }, 30000);
      }
      if (!entry.chunks[index]) {
        entry.chunks[index] = chunkBytes;
        entry.received += 1;
      }
      if (entry.received === entry.total) {
        this.chunkedIncoming.delete(transferId);
        const fullLength = entry.chunks.reduce((acc, c) => acc + (c?.length || 0), 0);
        const assembled = new Uint8Array(fullLength);
        let offset = 0;
        for (const chunk of entry.chunks) {
          if (chunk) {
            assembled.set(chunk, offset);
            offset += chunk.length;
          }
        }
        this.processSealedCiphertext(senderPeerId, assembled);
      }
      return;
    }

    if (data.type === 'Sealed' && data.ciphertext) {
      this.processSealedCiphertext(senderPeerId, toUint8Array(data.ciphertext));
      return;
    }
  }

  private processSealedCiphertext(senderPeerId: string, ciphertext: Uint8Array) {
    const connObj = this.connections.get(senderPeerId);
    if (!connObj?.session) return;

    try {
      const frame = connObj.session.openFrame(ciphertext) as {
        Msg?: {
          id: string;
          conversation: string;
          author: string;
          lamport: number;
          sent_at_ms: number;
          body: unknown;
          sig: number[];
        };
        Profile?: {
          name: string;
          avatar_hash?: unknown;
        };
        Typing?: boolean;
      };

      if (frame.Msg) {
        this.lamportClock = Math.max(this.lamportClock, frame.Msg.lamport) + 1;
        const bodyObj = frame.Msg.body as { Delete?: { target: string } };
        if (bodyObj?.Delete?.target) {
          useChatStore.getState().deleteMessage(bodyObj.Delete.target, frame.Msg.conversation);
          return;
        }

        const msgRecord: MessageRecord = {
          id: frame.Msg.id,
          conversation: frame.Msg.conversation,
          author: frame.Msg.author,
          lamport: frame.Msg.lamport,
          sentAtMs: frame.Msg.sent_at_ms,
          body: frame.Msg.body,
          sig: new Uint8Array(frame.Msg.sig),
          isDelivered: true,
        };
        this.events.onMessage?.(msgRecord);
      }

      if (frame.Profile && frame.Profile.name) {
        const remoteUserId = connObj.userId || connObj.session.remoteUserId();
        const updatedName = frame.Profile.name;
        connObj.name = updatedName;
        const remoteEdPub = new Uint8Array(connObj.session.remoteEdPub());

        useChatStore.getState().updateContactProfile(remoteUserId, updatedName, remoteEdPub);

        this.events.onPeerJoin?.({
          userId: remoteUserId,
          peerjsId: senderPeerId,
          name: updatedName,
          ed25519Pub: remoteEdPub,
          isAnchor: false,
        });
      }

      if (frame.Typing !== undefined) {
        this.events.onTyping?.(connObj.userId || connObj.session.remoteUserId(), frame.Typing);
      }
    } catch (err) {
      console.warn('Failed to decrypt incoming frame:', err);
    }
  }

  private async sendSealedFrame(frame: any) {
    for (const [_, connObj] of this.connections) {
      if (connObj.session && connObj.conn?.open) {
        try {
          const sealed: Uint8Array = connObj.session.sealFrame(frame);
          const CHUNK_SIZE = 16384; // Conservative WebRTC data-channel payload size.
          if (sealed.length <= CHUNK_SIZE) {
            await connObj.conn.send({ type: 'Sealed', ciphertext: sealed });
          } else {
            const transferId = `tf-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
            const totalChunks = Math.ceil(sealed.length / CHUNK_SIZE);
            for (let i = 0; i < totalChunks; i++) {
              const chunkData = sealed.subarray(i * CHUNK_SIZE, Math.min((i + 1) * CHUNK_SIZE, sealed.length));
              await connObj.conn.send({
                type: 'SealedChunk',
                transferId,
                index: i,
                total: totalChunks,
                data: chunkData,
              });
              if (i % 6 === 0 && totalChunks > 6) {
                await new Promise((r) => setTimeout(r, 4));
              }
            }
          }
        } catch (e) {
          console.warn('Failed to seal frame for peer:', e);
        }
      }
    }
  }

  public broadcastProfile(name: string) {
    this.profileName = name;
    this.sendSealedFrame({ Profile: { name, avatar_hash: null } });
  }

  public broadcastCallState(active: boolean) {
    if (active) {
      this.broadcastCallMessage('CallOffer');
      return;
    }
    this.broadcastCallMessage('CallEnd');
    this.calls.forEach((call) => call.close());
    this.calls.clear();
    this.pendingIncomingCalls.forEach((call) => call.close());
    this.pendingIncomingCalls.clear();
    this.pendingAcceptStreams.clear();
    this.localCallStream = null;
  }

  private broadcastCallMessage(
    type: 'CallOffer' | 'CallAccept' | 'CallEnd',
    targetPeerIds?: Set<string>
  ) {
    for (const [_, connObj] of this.connections) {
      if (connObj.session && connObj.conn.open && (!targetPeerIds || targetPeerIds.has(connObj.conn.peer))) {
        this.sendPeerData(connObj.conn.peer, {
          type,
          callerUserId: this.wasmIdentity.userId(),
          callerName: this.profileName,
          callerPeerId: this.peer?.id,
        });
      }
    }
  }

  public callAllPeers(stream: MediaStream) {
    if (!this.peer || this.isDestroyed) return;
    this.localCallStream = stream;
    if (this.pendingCallInvites.size > 0) {
      for (const peerId of this.pendingCallInvites) {
        const incomingCall = this.pendingIncomingCalls.get(peerId);
        if (incomingCall) {
          incomingCall.answer(stream);
          this.pendingIncomingCalls.delete(peerId);
        } else {
          this.pendingAcceptStreams.set(peerId, stream);
        }
      }
      this.broadcastCallMessage('CallAccept', this.pendingCallInvites);
      this.pendingCallInvites.clear();
    } else {
      for (const [peerId, connObj] of this.connections) {
        if (connObj.session && connObj.conn.open) this.callPeer(peerId, stream);
      }
      this.broadcastCallMessage('CallOffer');
    }
  }

  private handlePeerDisconnect(peerId: string, connection?: DataConnection) {
    const connObj = this.connections.get(peerId);
    if (connection && connObj?.conn !== connection) return;
    if (connObj) {
      if (connObj.userId) {
        this.events.onPeerLeave?.(connObj.userId);
      }
      this.connections.delete(peerId);
    }
    this.calls.get(peerId)?.close();
    this.calls.delete(peerId);
    this.pendingIncomingCalls.delete(peerId);
    this.pendingAcceptStreams.delete(peerId);
    this.removeRemoteStream(peerId);
  }

  private sendPeerData(peerId: string, data: unknown) {
    const connection = this.connections.get(peerId)?.conn;
    if (!connection?.open || this.isDestroyed) return;
    try {
      const result = connection.send(data);
      if (result instanceof Promise) {
        void result.catch((error: unknown) => {
          console.warn('Failed to send PeerJS data to peer:', peerId, error);
        });
      }
    } catch (error) {
      console.warn('Failed to send PeerJS data to peer:', peerId, error);
    }
  }

  private callPeer(peerId: string, stream: MediaStream) {
    if (!this.peer || this.isDestroyed || this.calls.has(peerId)) return;
    const call = this.peer.call(peerId, stream);
    if (!call) return;
    this.calls.set(peerId, call);
    call.on('stream', (remoteStream) => {
      this.remoteStreams.set(peerId, remoteStream);
      this.events.onStream?.(peerId, remoteStream);
    });
    call.on('close', () => {
      this.calls.delete(peerId);
      this.removeRemoteStream(peerId);
    });
    call.on('error', (error) => {
      console.warn('PeerJS media call error:', error);
      this.calls.delete(peerId);
      this.removeRemoteStream(peerId);
    });
  }

  private removeRemoteStream(peerId: string) {
    const stream = this.remoteStreams.get(peerId);
    if (!stream) return;
    this.remoteStreams.delete(peerId);
    this.events.onStreamRemoved?.(peerId, stream);
  }

  public async broadcastTextMessage(conversation: string, text: string) {
    const wasm = useChatStore.getState().wasm;
    if (!wasm) return;

    this.lamportClock += 1;
    const msgId = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const now = Date.now();

    const signedMsg = wasm.createMessage(
      this.wasmIdentity,
      msgId,
      conversation,
      this.wasmIdentity.userId(),
      this.lamportClock,
      now,
      { Text: { markdown: text } }
    ) as { id: string; conversation: string; author: string; lamport: number; sent_at_ms: number; body: unknown; sig: number[] };

    this.sendSealedFrame({ Msg: signedMsg });

    const localMsg: MessageRecord = {
      id: msgId,
      conversation,
      author: this.wasmIdentity.userId(),
      lamport: this.lamportClock,
      sentAtMs: now,
      body: { Text: { markdown: text } },
      sig: new Uint8Array(signedMsg.sig),
      isDelivered: true,
    };

    this.events.onMessage?.(localMsg);
  }

  public async broadcastFileMessage(
    conversation: string,
    file: { name: string; size: number; mime: string; dataUrl: string; manifestId?: string }
  ) {
    const wasm = useChatStore.getState().wasm;
    if (!wasm) return;

    this.lamportClock += 1;
    const msgId = `msg-file-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const now = Date.now();
    const manifestId = file.manifestId || `f-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    const fileBody = {
      File: {
        manifest_id: manifestId,
        name: file.name,
        size: file.size,
        mime: file.mime,
        data_url: file.dataUrl,
      },
    };

    const signedMsg = wasm.createMessage(
      this.wasmIdentity,
      msgId,
      conversation,
      this.wasmIdentity.userId(),
      this.lamportClock,
      now,
      fileBody
    ) as { id: string; conversation: string; author: string; lamport: number; sent_at_ms: number; body: unknown; sig: number[] };

    this.sendSealedFrame({ Msg: signedMsg });

    const localMsg: MessageRecord = {
      id: msgId,
      conversation,
      author: this.wasmIdentity.userId(),
      lamport: this.lamportClock,
      sentAtMs: now,
      body: fileBody,
      sig: new Uint8Array(signedMsg.sig),
      isDelivered: true,
    };

    this.events.onMessage?.(localMsg);
  }

  public async broadcastDeleteMessage(conversation: string, targetMsgId: string) {
    const wasm = useChatStore.getState().wasm;
    if (!wasm) return;

    this.lamportClock += 1;
    const msgId = `msg-del-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const now = Date.now();
    const deleteBody = {
      Delete: {
        target: targetMsgId,
      },
    };

    const signedMsg = wasm.createMessage(
      this.wasmIdentity,
      msgId,
      conversation,
      this.wasmIdentity.userId(),
      this.lamportClock,
      now,
      deleteBody
    ) as { id: string; conversation: string; author: string; lamport: number; sent_at_ms: number; body: unknown; sig: number[] };

    this.sendSealedFrame({ Msg: signedMsg });
    await useChatStore.getState().deleteMessage(targetMsgId, conversation);
  }

  public sendTyping(isTyping: boolean) {
    this.sendSealedFrame({ Typing: isTyping });
  }

  public close() {
    this.isDestroyed = true;
    this.calls.forEach((call) => call.close());
    this.calls.clear();
    this.pendingIncomingCalls.forEach((call) => call.close());
    this.pendingIncomingCalls.clear();
    this.pendingAcceptStreams.clear();
    this.connections.forEach(({ conn }) => conn.close());
    this.connections.clear();
    this.remoteStreams.clear();
    this.pendingCallInvites.clear();
    this.chunkedIncoming.clear();
    this.localCallStream = null;
    this.anchorConn?.close();
    this.anchorConn = null;
    this.anchorConns.forEach((connection) => connection.close());
    this.anchorConns.clear();
    this.anchorMembers.clear();
    this.peer?.destroy();
    this.peer = null;
    this.anchorPeer?.destroy();
    this.anchorPeer = null;
    this.currentAnchorId = null;
    this.peerConstructor = null;
  }
}
