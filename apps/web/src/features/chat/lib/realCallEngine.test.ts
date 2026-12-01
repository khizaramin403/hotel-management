import { afterEach, describe, expect, it, vi } from "vitest";
import type { IceServerConfig } from "@/lib/api/endpoints/chat";
import type { SocketClient } from "@/lib/socket";
import { makeStore } from "@/store";
import {
  MockCallEngine,
  RealCallEngine,
  MICROPHONE_ACCESS_ERROR_MESSAGE,
  MicrophoneAccessError,
  getCallEngine,
  resetCallEngine,
  setCallEngine,
} from "./callEngine";
import {
  acceptIncomingCallFlow,
  bindCallEngineCallbacks,
  handleAnsweredCallSocketEvent,
  handleRejectedCallSocketEvent,
  initiateOutgoingCall,
} from "./callSignaling";

class FakeMediaStreamTrack {
  readonly kind = "audio";
  enabled = true;
  readyState: MediaStreamTrackState = "live";
  stop = vi.fn(() => {
    this.readyState = "ended";
  });
  private listeners = new Map<string, Set<() => void>>();

  addEventListener(event: string, cb: () => void): void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(cb);
  }

  removeEventListener(event: string, cb: () => void): void {
    this.listeners.get(event)?.delete(cb);
  }

  triggerEnded(): void {
    this.readyState = "ended";
    for (const cb of this.listeners.get("ended") ?? []) {
      cb();
    }
  }
}

class FakeMediaStream {
  constructor(public readonly tracks: FakeMediaStreamTrack[]) {}
  getTracks(): FakeMediaStreamTrack[] {
    return this.tracks;
  }
  getAudioTracks(): FakeMediaStreamTrack[] {
    return this.tracks.filter((t) => t.kind === "audio");
  }
}

class FakeRTCPeerConnection {
  readonly config: RTCConfiguration;
  connectionState: RTCPeerConnectionState = "new";
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  addedTracks: FakeMediaStreamTrack[] = [];
  addedIceCandidates: RTCIceCandidateInit[] = [];
  closed = false;
  replaceTrackSpy = vi.fn(async () => {});

  onicecandidate: ((event: RTCPeerConnectionIceEvent) => void) | null = null;
  ontrack: ((event: RTCTrackEvent) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;

  constructor(config: RTCConfiguration) {
    this.config = config;
  }

  addTrack(track: FakeMediaStreamTrack): RTCRtpSender {
    this.addedTracks.push(track);
    return {
      track: track as unknown as MediaStreamTrack,
      replaceTrack: this.replaceTrackSpy,
    } as unknown as RTCRtpSender;
  }

  getSenders(): RTCRtpSender[] {
    return this.addedTracks.map(
      (track) =>
        ({
          track: track as unknown as MediaStreamTrack,
          replaceTrack: this.replaceTrackSpy,
        }) as unknown as RTCRtpSender,
    );
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: "offer", sdp: "v=0\r\ns=Fake Offer\r\n" };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: "answer", sdp: "v=0\r\ns=Fake Answer\r\n" };
  }

  async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = desc;
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = desc;
  }

  async addIceCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    this.addedIceCandidates.push(candidate);
  }

  close(): void {
    this.closed = true;
    this.connectionState = "closed";
  }

  emitIceCandidate(candidate: RTCIceCandidateInit): void {
    this.onicecandidate?.({
      candidate: {
        ...candidate,
        toJSON: () => candidate,
      },
    } as unknown as RTCPeerConnectionIceEvent);
  }

  emitRemoteTrack(): void {
    const remoteTrack = new FakeMediaStreamTrack();
    const remoteStream = new FakeMediaStream([remoteTrack]);
    this.ontrack?.({
      track: remoteTrack as unknown as MediaStreamTrack,
      streams: [remoteStream as unknown as MediaStream],
    } as unknown as RTCTrackEvent);
  }

  emitConnectionState(next: RTCPeerConnectionState): void {
    this.connectionState = next;
    this.onconnectionstatechange?.();
  }
}

function createFakeSocket(): SocketClient & { emitted: Array<{ event: string; payload: unknown }> } {
  const emitted: Array<{ event: string; payload: unknown }> = [];
  return {
    emitted,
    connect: vi.fn(),
    disconnect: vi.fn(),
    isConnected: () => true,
    on: vi.fn(),
    off: vi.fn(),
    async emit(event, payload) {
      emitted.push({ event, payload });
      return undefined as never;
    },
  };
}

describe("RealCallEngine and engine selection", () => {
  afterEach(() => {
    resetCallEngine();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    document.querySelectorAll('[data-testid="call-remote-audio"]').forEach((el) => el.remove());
  });

  it("selects MockCallEngine in chat mock mode and RealCallEngine in real mode", () => {
    vi.stubEnv("NEXT_PUBLIC_USE_MOCKS", "true");
    vi.stubEnv("NEXT_PUBLIC_MOCK_MODULES", "chat");
    expect(getCallEngine()).toBeInstanceOf(MockCallEngine);

    vi.stubEnv("NEXT_PUBLIC_MOCK_MODULES", "auth");
    expect(getCallEngine()).toBeInstanceOf(RealCallEngine);

    vi.stubEnv("NEXT_PUBLIC_USE_MOCKS", "false");
    resetCallEngine();
    expect(getCallEngine()).toBeInstanceOf(RealCallEngine);
  });

  it("creates offer/answer with iceServers, buffers ICE, attaches hidden audio, toggles mute, and stops tracks on cleanup", async () => {
    const iceServers: IceServerConfig[] = [
      { urls: "stun:localhost:3478" },
      { urls: "turn:localhost:3478", username: "123:1", credential: "hmac" },
    ];
    const track = new FakeMediaStreamTrack();
    const getUserMedia = vi.fn(
      async () => new FakeMediaStream([track]) as unknown as MediaStream,
    );
    let createdPc: FakeRTCPeerConnection | undefined;

    const engine = new RealCallEngine({
      getIceServers: vi.fn(async () => iceServers),
      getUserMedia,
      createPeerConnection: (config) => {
        createdPc = new FakeRTCPeerConnection(config);
        return createdPc as unknown as RTCPeerConnection;
      },
    });

    const onIceCandidate = vi.fn();
    engine.setCallbacks({ onIceCandidate });

    const offer = await engine.startOffer(15);
    expect(offer).toEqual({ type: "offer", sdp: "v=0\r\ns=Fake Offer\r\n" });
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true, video: false });
    if (!createdPc) {
      throw new Error("Expected RTCPeerConnection to be created");
    }
    const pc = createdPc;
    expect(pc.config.iceServers).toEqual(iceServers);
    expect(pc.addedTracks).toEqual([track]);

    // ICE candidate arriving before answer/remoteDescription must be buffered
    await engine.addIceCandidate({ candidate: "candidate:early" });

    // Outgoing ICE candidate triggers callback
    pc.emitIceCandidate({ candidate: "candidate:local-1" });
    expect(onIceCandidate).toHaveBeenCalledWith(15, { candidate: "candidate:local-1" });

    // Handling answer sets remoteDescription and flushes buffered ICE candidate
    await engine.handleAnswer({ type: "answer", sdp: "v=0\r\ns=Remote Answer\r\n" });
    expect(pc.remoteDescription).toEqual({
      type: "answer",
      sdp: "v=0\r\ns=Remote Answer\r\n",
    });
    expect(pc.addedIceCandidates).toEqual([{ candidate: "candidate:early" }]);

    // Remote track creates a hidden <audio> element
    pc.emitRemoteTrack();
    const audioEl = document.querySelector<HTMLAudioElement>('[data-testid="call-remote-audio"]');
    expect(audioEl).not.toBeNull();
    expect(audioEl?.style.display).toBe("none");

    // Mute toggles track.enabled
    expect(engine.setMuted(true)).toBe(true);
    expect(track.enabled).toBe(false);
    expect(engine.setMuted(false)).toBe(false);
    expect(track.enabled).toBe(true);

    // Cleanup stops tracks, closes PC, and removes hidden audio element
    engine.cleanup();
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(pc.closed).toBe(true);
    expect(document.querySelector('[data-testid="call-remote-audio"]')).toBeNull();
  });

  it("throws MicrophoneAccessError when getUserMedia permission is denied", async () => {
    const engine = new RealCallEngine({
      getUserMedia: vi.fn(async () => {
        throw new DOMException("Permission denied", "NotAllowedError");
      }),
    });

    await expect(engine.startOffer(1)).rejects.toBeInstanceOf(MicrophoneAccessError);
    await expect(engine.startOffer(1)).rejects.toThrow(MICROPHONE_ACCESS_ERROR_MESSAGE);
  });

  it("maps RTCPeerConnection state transitions to Redux callSlice (timer starts only on connected; failed ends call)", async () => {
    const store = makeStore();
    const socket = createFakeSocket();
    const track = new FakeMediaStreamTrack();
    let createdPc: FakeRTCPeerConnection | null = null;

    const engine = new RealCallEngine({
      getIceServers: async () => [{ urls: "stun:localhost:3478" }],
      getUserMedia: async () => new FakeMediaStream([track]) as unknown as MediaStream,
      createPeerConnection: (config) => {
        createdPc = new FakeRTCPeerConnection(config);
        return createdPc as unknown as RTCPeerConnection;
      },
    });
    setCallEngine(engine);

    // 1. Initiate outgoing call -> ringing, startedAt null
    const started = await initiateOutgoingCall({
      conversationId: 22,
      peerName: "Reception",
      dispatch: store.dispatch,
      getState: store.getState,
      socket,
    });
    expect(started).toBe(true);
    expect(store.getState().call.status).toBe("ringing");
    expect(store.getState().call.startedAt).toBeNull();

    // 2. Remote answers -> connecting, timer NOT started yet
    await handleAnsweredCallSocketEvent({
      conversationId: 22,
      sdp: { type: "answer", sdp: "v=0\r\ns=Answer\r\n" },
      dispatch: store.dispatch,
      getState: store.getState,
    });
    expect(store.getState().call.status).toBe("connecting");
    expect(store.getState().call.startedAt).toBeNull();

    // 3. RTCPeerConnection reaches 'connected' -> status becomes 'connected' and timer starts
    createdPc!.emitConnectionState("connected");
    expect(store.getState().call.status).toBe("connected");
    expect(store.getState().call.startedAt).not.toBeNull();

    // 4. RTCPeerConnection transitions to 'failed' -> ends call, cleans up tracks, emits call:end
    createdPc!.emitConnectionState("failed");
    expect(store.getState().call.status).toBe("ended");
    expect(track.stop).toHaveBeenCalled();
    expect(socket.emitted).toContainEqual({
      event: "call:end",
      payload: { conversationId: 22 },
    });
  });

  it("handles incoming acceptOffer -> connecting -> connected and busy rejection", async () => {
    const store = makeStore();
    const socket = createFakeSocket();
    const track = new FakeMediaStreamTrack();
    let createdPc: FakeRTCPeerConnection | null = null;

    const engine = new RealCallEngine({
      getIceServers: async () => [{ urls: "stun:localhost:3478" }],
      getUserMedia: async () => new FakeMediaStream([track]) as unknown as MediaStream,
      createPeerConnection: (config) => {
        createdPc = new FakeRTCPeerConnection(config);
        return createdPc as unknown as RTCPeerConnection;
      },
    });
    setCallEngine(engine);
    bindCallEngineCallbacks({ dispatch: store.dispatch, getState: store.getState, socket });

    // Incoming call accepted -> connecting until PC reaches connected
    await acceptIncomingCallFlow({
      conversationId: 33,
      dispatch: store.dispatch,
      getState: store.getState,
      socket,
    });
    expect(socket.emitted).toContainEqual({
      event: "call:answer",
      payload: { conversationId: 33, sdp: { type: "answer", sdp: "v=0\r\ns=Fake Answer\r\n" } },
    });

    // Simulate incoming call ringing state on caller and receiving busy
    await initiateOutgoingCall({
      conversationId: 44,
      peerName: "Guest",
      dispatch: store.dispatch,
      getState: store.getState,
      socket,
    });
    expect(store.getState().call.status).toBe("ringing");

    handleRejectedCallSocketEvent({
      conversationId: 44,
      reason: "busy",
      dispatch: store.dispatch,
      getState: store.getState,
    });
    expect(store.getState().call.status).toBe("ended");
    expect(store.getState().call.error).toBe("User is busy on another call.");
    expect(createdPc).not.toBeNull();
  });

  it("reports device error when microphone is removed during active call", async () => {
    const track = new FakeMediaStreamTrack();
    let createdPc: FakeRTCPeerConnection | undefined;
    const onDeviceError = vi.fn();

    const engine = new RealCallEngine(
      {
        getIceServers: async () => [],
        getUserMedia: async () => new FakeMediaStream([track]) as unknown as MediaStream,
        enumerateDevices: async () => [{ kind: "audiooutput" } as MediaDeviceInfo],
        createPeerConnection: (config) => {
          createdPc = new FakeRTCPeerConnection(config);
          return createdPc as unknown as RTCPeerConnection;
        },
      },
      { onDeviceError },
    );

    await engine.startOffer(55);
    expect(createdPc).toBeDefined();

    track.triggerEnded();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(onDeviceError).toHaveBeenCalledWith(55, MICROPHONE_ACCESS_ERROR_MESSAGE);
    engine.cleanup();
  });
});
