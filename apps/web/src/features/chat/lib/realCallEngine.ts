import { getIceServers, type IceServerConfig } from "@/lib/api/endpoints/chat";
import type { CallEngine, CallEngineCallbacks } from "./callEngine";

export const MICROPHONE_ACCESS_ERROR_MESSAGE = "Microphone access is needed for calls";

export class MicrophoneAccessError extends Error {
  constructor(message: string = MICROPHONE_ACCESS_ERROR_MESSAGE) {
    super(message);
    this.name = "MicrophoneAccessError";
  }
}

export interface RealCallEngineDependencies {
  getIceServers?: () => Promise<IceServerConfig[]>;
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  enumerateDevices?: () => Promise<MediaDeviceInfo[]>;
  createPeerConnection?: (config: RTCConfiguration) => RTCPeerConnection;
  createAudioElement?: () => HTMLAudioElement;
}

function defaultGetUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    return Promise.reject(new MicrophoneAccessError());
  }
  return navigator.mediaDevices.getUserMedia(constraints);
}

function defaultEnumerateDevices(): Promise<MediaDeviceInfo[]> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) {
    return Promise.resolve([]);
  }
  return navigator.mediaDevices.enumerateDevices();
}

function defaultCreatePeerConnection(config: RTCConfiguration): RTCPeerConnection {
  if (typeof RTCPeerConnection === "undefined") {
    throw new Error("WebRTC is not supported in this browser");
  }
  return new RTCPeerConnection(config);
}

function defaultCreateAudioElement(): HTMLAudioElement {
  const audio = document.createElement("audio");
  audio.autoplay = true;
  audio.setAttribute("playsinline", "true");
  audio.setAttribute("data-testid", "call-remote-audio");
  audio.style.display = "none";
  return audio;
}

export class RealCallEngine implements CallEngine {
  readonly managesConnectionState = true;

  private readonly getIceServersFn: () => Promise<IceServerConfig[]>;
  private readonly getUserMediaFn: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  private readonly enumerateDevicesFn: () => Promise<MediaDeviceInfo[]>;
  private readonly createPeerConnectionFn: (config: RTCConfiguration) => RTCPeerConnection;
  private readonly createAudioElementFn: () => HTMLAudioElement;

  private callbacks: CallEngineCallbacks = {};
  private peerConnection: RTCPeerConnection | null = null;
  private localStream: MediaStream | null = null;
  private remoteAudioElement: HTMLAudioElement | null = null;
  private conversationId: number | null = null;
  private pendingRemoteCandidates: unknown[] = [];
  private muted = false;
  private deviceChangeHandler: (() => void) | null = null;
  private trackEndedCleanups: Array<() => void> = [];

  constructor(deps: RealCallEngineDependencies = {}, callbacks: CallEngineCallbacks = {}) {
    this.getIceServersFn = deps.getIceServers ?? getIceServers;
    this.getUserMediaFn = deps.getUserMedia ?? defaultGetUserMedia;
    this.enumerateDevicesFn = deps.enumerateDevices ?? defaultEnumerateDevices;
    this.createPeerConnectionFn = deps.createPeerConnection ?? defaultCreatePeerConnection;
    this.createAudioElementFn = deps.createAudioElement ?? defaultCreateAudioElement;
    this.callbacks = callbacks;
  }

  setCallbacks(callbacks: CallEngineCallbacks): void {
    this.callbacks = callbacks;
  }

  async startOffer(conversationId: number): Promise<unknown> {
    this.cleanup();
    this.conversationId = conversationId;

    try {
      const stream = await this.acquireAudioStream();
      const pc = await this.setupPeerConnection(conversationId, stream);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      return {
        type: offer.type,
        sdp: offer.sdp,
      };
    } catch (error: unknown) {
      this.cleanup();
      throw error;
    }
  }

  async acceptOffer(conversationId: number, remoteOfferSdp: unknown): Promise<unknown> {
    this.cleanup();
    this.conversationId = conversationId;

    try {
      const stream = await this.acquireAudioStream();
      const pc = await this.setupPeerConnection(conversationId, stream);
      await pc.setRemoteDescription(remoteOfferSdp as RTCSessionDescriptionInit);
      await this.flushPendingCandidates(pc);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      return {
        type: answer.type,
        sdp: answer.sdp,
      };
    } catch (error: unknown) {
      this.cleanup();
      throw error;
    }
  }

  async handleAnswer(remoteAnswerSdp: unknown): Promise<void> {
    const pc = this.peerConnection;
    if (!pc) {
      return;
    }
    await pc.setRemoteDescription(remoteAnswerSdp as RTCSessionDescriptionInit);
    await this.flushPendingCandidates(pc);
  }

  async addIceCandidate(candidate: unknown): Promise<void> {
    const pc = this.peerConnection;
    if (!pc || !pc.remoteDescription) {
      this.pendingRemoteCandidates.push(candidate);
      return;
    }
    await pc.addIceCandidate(candidate as RTCIceCandidateInit);
  }

  setMuted(muted: boolean): boolean {
    this.muted = muted;
    if (this.localStream) {
      for (const track of this.localStream.getAudioTracks()) {
        track.enabled = !muted;
      }
    }
    return this.muted;
  }

  isMuted(): boolean {
    return this.muted;
  }

  cleanup(): void {
    this.detachDeviceListeners();

    const pc = this.peerConnection;
    this.peerConnection = null;
    if (pc) {
      pc.onicecandidate = null;
      pc.ontrack = null;
      pc.onconnectionstatechange = null;
      try {
        pc.close();
      } catch {
        // Ignore close errors on already-closed peer connections.
      }
    }

    const stream = this.localStream;
    this.localStream = null;
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track stop failures during teardown.
        }
      }
    }

    const audio = this.remoteAudioElement;
    this.remoteAudioElement = null;
    if (audio) {
      try {
        audio.pause();
      } catch {
        // Ignore jsdom or browser pause failures.
      }
      audio.srcObject = null;
      audio.remove();
    }

    this.conversationId = null;
    this.pendingRemoteCandidates = [];
    this.muted = false;
  }

  private async acquireAudioStream(): Promise<MediaStream> {
    let stream: MediaStream;
    try {
      stream = await this.getUserMediaFn({ audio: true, video: false });
    } catch {
      throw new MicrophoneAccessError(MICROPHONE_ACCESS_ERROR_MESSAGE);
    }

    this.localStream = stream;
    for (const track of stream.getAudioTracks()) {
      track.enabled = !this.muted;
    }
    this.attachDeviceListeners(stream);
    return stream;
  }

  private async setupPeerConnection(
    conversationId: number,
    stream: MediaStream,
  ): Promise<RTCPeerConnection> {
    const iceServers = await this.getIceServersFn().catch(() => [] as IceServerConfig[]);
    const pc = this.createPeerConnectionFn({
      iceServers: iceServers as RTCIceServer[],
    });
    this.peerConnection = pc;

    for (const track of stream.getTracks()) {
      pc.addTrack(track, stream);
    }

    pc.onicecandidate = (event: RTCPeerConnectionIceEvent) => {
      if (!event.candidate || this.conversationId !== conversationId) {
        return;
      }
      const payload =
        typeof event.candidate.toJSON === "function"
          ? event.candidate.toJSON()
          : event.candidate;
      this.callbacks.onIceCandidate?.(conversationId, payload);
    };

    pc.ontrack = (event: RTCTrackEvent) => {
      if (this.conversationId !== conversationId) {
        return;
      }
      this.attachRemoteTrack(event);
    };

    pc.onconnectionstatechange = () => {
      if (this.conversationId !== conversationId) {
        return;
      }
      this.callbacks.onConnectionStateChange?.(conversationId, pc.connectionState);
    };

    return pc;
  }

  private attachRemoteTrack(event: RTCTrackEvent): void {
    if (typeof document === "undefined") {
      return;
    }

    if (!this.remoteAudioElement) {
      const audio = this.createAudioElementFn();
      if (document.body && !audio.isConnected) {
        document.body.appendChild(audio);
      }
      this.remoteAudioElement = audio;
    }

    const remoteStream =
      event.streams[0] ??
      (typeof MediaStream !== "undefined" ? new MediaStream([event.track]) : null);

    if (remoteStream) {
      this.remoteAudioElement.srcObject = remoteStream;
    }

    if (typeof this.remoteAudioElement.play === "function") {
      try {
        void Promise.resolve(this.remoteAudioElement.play()).catch(() => {});
      } catch {
        // Ignore unimplemented or autoplay-blocked play() rejections.
      }
    }
  }

  private async flushPendingCandidates(pc: RTCPeerConnection): Promise<void> {
    if (this.pendingRemoteCandidates.length === 0) {
      return;
    }
    const queued = [...this.pendingRemoteCandidates];
    this.pendingRemoteCandidates = [];
    for (const candidate of queued) {
      await pc.addIceCandidate(candidate as RTCIceCandidateInit);
    }
  }

  private attachDeviceListeners(stream: MediaStream): void {
    this.detachDeviceListeners();

    for (const track of stream.getAudioTracks()) {
      const onEnded = () => {
        void this.handleAudioDeviceChange();
      };
      if (typeof track.addEventListener === "function") {
        track.addEventListener("ended", onEnded);
        this.trackEndedCleanups.push(() => track.removeEventListener("ended", onEnded));
      }
    }

    if (typeof navigator !== "undefined" && navigator.mediaDevices?.addEventListener) {
      const onDeviceChange = () => {
        void this.handleAudioDeviceChange();
      };
      navigator.mediaDevices.addEventListener("devicechange", onDeviceChange);
      this.deviceChangeHandler = onDeviceChange;
    }
  }

  private detachDeviceListeners(): void {
    for (const remove of this.trackEndedCleanups) {
      remove();
    }
    this.trackEndedCleanups = [];

    if (
      this.deviceChangeHandler &&
      typeof navigator !== "undefined" &&
      navigator.mediaDevices?.removeEventListener
    ) {
      navigator.mediaDevices.removeEventListener("devicechange", this.deviceChangeHandler);
    }
    this.deviceChangeHandler = null;
  }

  private async handleAudioDeviceChange(): Promise<void> {
    if (!this.peerConnection || this.conversationId === null) {
      return;
    }

    const activeTrack = this.localStream?.getAudioTracks()[0];
    const devices = await this.enumerateDevicesFn().catch(() => [] as MediaDeviceInfo[]);
    const hasAudioInput =
      devices.length === 0 || devices.some((device) => device.kind === "audioinput");

    if (!hasAudioInput) {
      this.callbacks.onDeviceError?.(this.conversationId, MICROPHONE_ACCESS_ERROR_MESSAGE);
      return;
    }

    if (activeTrack && activeTrack.readyState !== "ended") {
      return;
    }

    try {
      const replacementStream = await this.getUserMediaFn({ audio: true, video: false });
      const replacementTrack = replacementStream.getAudioTracks()[0];
      if (!replacementTrack || !this.peerConnection) {
        for (const t of replacementStream.getTracks()) {
          t.stop();
        }
        return;
      }

      replacementTrack.enabled = !this.muted;
      const senders =
        typeof this.peerConnection.getSenders === "function"
          ? this.peerConnection.getSenders()
          : [];
      const audioSender = senders.find((sender) => sender.track?.kind === "audio") ?? senders[0];
      if (audioSender && typeof audioSender.replaceTrack === "function") {
        await audioSender.replaceTrack(replacementTrack);
      }

      const oldStream = this.localStream;
      this.localStream = replacementStream;
      if (oldStream) {
        for (const oldTrack of oldStream.getTracks()) {
          oldTrack.stop();
        }
      }
      this.attachDeviceListeners(replacementStream);
    } catch {
      this.callbacks.onDeviceError?.(this.conversationId, MICROPHONE_ACCESS_ERROR_MESSAGE);
    }
  }
}
