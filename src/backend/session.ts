import type { SSHConnectionConfig } from '../types';
import type { SSHDuplex } from '../ssh/duplex';
import type { SSHChannel } from '../ssh/channel';
import type { SSHChannelStream } from '../ssh/channel-stream';
import { SSHAuthDefectError, SSHKeyExchangeError, type SessionChannelEvent } from '../ssh/client';
import { SSHConnection, type JumpHop } from './connection';
import { SFTPHandler } from './sftp-handler';
import { ProcessSnapshotSampler } from './process-snapshot-sampler';
import { PROCESS_MONITOR_COMMAND, PROCESS_SNAPSHOT_MARKER } from './process-monitor-command';
import { retainTrailingMarkerPrefix } from './process-framing';
import { JUMP_PROBE_COMMAND, parseExitIp, parseSystemProbe, SYSTEM_PROBE_COMMAND } from './system-info';

type Phase = 'connecting' | 'pty' | 'shell' | 'ready' | 'closed';
interface PendingSFTPChannelOpen {
  readonly channelID: number;
  readonly channel: SSHChannel;
  timeout: ReturnType<typeof setTimeout> | null;
  cancelled: boolean;
}
interface PendingProcessChannelOpen {
  readonly channelID: number;
  readonly channel: SSHChannel;
  timeout: ReturnType<typeof setTimeout> | null;
  cancelled: boolean;
}
interface PendingProcessKillChannel {
  readonly channelID: number;
  readonly channel: SSHChannel;
  readonly requestId: string;
  readonly pid: number;
  timeout: ReturnType<typeof setTimeout> | null;
  cancelled: boolean;
  openConfirmed: boolean;
  stdoutDecoder: TextDecoder;
  stderrDecoder: TextDecoder;
  stdout: string;
  stderr: string;
  stdoutBytes: number;
  stderrBytes: number;
  finalized: boolean;
}
interface PendingSystemProbeChannel {
  readonly channelID: number;
  readonly channel: SSHChannel;
  timeout: ReturnType<typeof setTimeout> | null;
  cancelled: boolean;
  decoder: TextDecoder;
  output: string;
  outputBytes: number;
  reported: boolean;
}
const MAX_QUEUED_INPUT = 1024 * 1024;
const MAX_QUEUED_SFTP_UPLOAD = 1024 * 1024;
const SFTP_CHANNEL_OPEN_TIMEOUT_MS = 15_000;
const PROCESS_CHANNEL_OPEN_TIMEOUT_MS = 15_000;
const PROCESS_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const PROCESS_KILL_CHANNEL_OPEN_TIMEOUT_MS = 15_000;
// Bound the per-kill stdout/stderr payload returned to the browser. `kill` usually produces no
// output on success, but a hostile or buggy server could dump arbitrary data through the exec
// channel; cap the bytes we keep per stream so one bad request cannot exhaust worker memory.
const PROCESS_KILL_MAX_BUFFER_BYTES = 4 * 1024;
const SYSTEM_PROBE_TIMEOUT_MS = 10_000;
const SYSTEM_PROBE_MAX_BUFFER_BYTES = 16 * 1024;

export class SSHSession {
  private readonly encoder = new TextEncoder();
  private readonly connection: SSHConnection;
  private phase: Phase = 'connecting';
  private shellChannel!: SSHChannel;
  private pendingChannelRequest: 'pty' | 'shell' | 'exec' | null = null;
  private sftpChannel: SSHChannel | null = null;
  private sftpHandler: SFTPHandler | null = null;
  private sftpWebSocket: WebSocket | null = null;
  private sftpAttachUrl = '';
  private sftpTaskChain: Promise<void> = Promise.resolve();
  private sftpQueuedUploadBytes = 0;
  private pendingSFTPChannelOpen: PendingSFTPChannelOpen | null = null;
  private processChannel: SSHChannel | null = null;
  private processWebSocket: WebSocket | null = null;
  private processAttachUrl = '';
  private processBuffer = '';
  private readonly processSnapshotSampler = new ProcessSnapshotSampler();
  private processDecoder = new TextDecoder();
  private pendingProcessChannelOpen: PendingProcessChannelOpen | null = null;
  // Concurrent `kill -TERM <pid>` requests, keyed by local channel ID. Each request gets its
  // own exec channel so the top-monitor channel stays undisturbed.
  private readonly pendingProcessKillChannels = new Map<number, PendingProcessKillChannel>();
  private systemProbe: PendingSystemProbeChannel | null = null;
  private inputQueue: Uint8Array[] = [];
  private queueHeadOffset = 0;
  private queuedBytes = 0;
  private flushingInput = false;
  private shellTimer: ReturnType<typeof setTimeout> | null = null;
  private lifetimeTimer: ReturnType<typeof setTimeout> | null = null;
  private execExitCode: number | null = null;
  private execSignal: string | null = null;
  private execOutputBytes = 0;
  private pendingHostConfirmation: { fingerprint: string; resolve: (accepted: boolean) => void } | null = null;

  constructor(private readonly ws: WebSocket, socket: SSHDuplex, private readonly config: SSHConnectionConfig, jumps: JumpHop[] = []) {
    this.connection = new SSHConnection(socket, config, jumps, {
      status: (event, message) => this.status(event, message),
      hostKey: async (fingerprint, keyType, trusted) => {
        if (!trusted) return this.confirmHostKey(fingerprint, keyType, config.expectedFingerprint);
        this.sendJson({ type: 'host_key', fingerprint, keyType, trusted });
        return true;
      },
      disconnected: (error, event) => error ? this.fail(error, event ?? 'read_error') : this.close(true),
    });
  }

  private get client() { return this.connection.client; }

  private createChannel() {
    return this.client.createSessionChannel((channel, event) => this.handleChannel(channel, event));
  }

  async start(): Promise<void> {
    if (this.config.timeoutMs) this.lifetimeTimer = setTimeout(() => this.fail(new Error('CLI session timed out'), 'session_timeout'), this.config.timeoutMs);
    try {
      await this.connection.start();
      if (this.phase === 'closed') throw new Error('SSH session closed');
      if (this.config.mode === 'forward' || this.config.mode === 'sftp') {
        this.phase = 'ready';
        this.sendJson({ type: 'ready' });
        if (this.config.mode === 'sftp' && this.sftpAttachUrl) this.sendJson({ type: 'sftp_attach', url: this.sftpAttachUrl });
        return;
      }
      this.status('auth_success', 'SSH authentication succeeded; opening terminal');
      this.phase = 'pty';
      const { channel, open } = this.createChannel();
      this.shellChannel = channel;
      await open();
    } catch (error) {
      this.fail(error, 'read_error');
      throw error;
    }
  }

  isForwardReady(): boolean { return this.config.mode === 'forward' && this.phase === 'ready'; }

  async openForward(port: number): Promise<SSHChannelStream> {
    if (!this.isForwardReady()) throw new Error('Forwarding SSH connection is not ready');
    // HTTP 预览始终限定在最终主机回环，跳板地址不能从预览请求传入。
    return this.client.openDirectTCPIP('127.0.0.1', port, 60_000);
  }

  async handleClientMessage(message: string | ArrayBuffer): Promise<void> {
    if (this.phase === 'closed') return;
    if (message instanceof ArrayBuffer) {
      if (this.config.mode) throw new Error('Terminal input is disabled for this session');
      if (message.byteLength > 64 * 1024) throw new Error('Binary terminal input exceeds 64 KiB');
      this.queueInput(new Uint8Array(message));
      return;
    }

    let frame: unknown;
    try { frame = JSON.parse(message); } catch { throw new Error('Invalid WebSocket control JSON'); }
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw new Error('Invalid WebSocket control message');
    const value = frame as Record<string, unknown>;
    if (value.type === 'host_key_decision') {
      const pending = this.pendingHostConfirmation;
      if (!pending || typeof value.accept !== 'boolean' || value.fingerprint !== pending.fingerprint) throw new Error('Invalid host key decision');
      this.pendingHostConfirmation = null;
      pending.resolve(value.accept);
      return;
    }
    if (value.type === 'ping') {
      this.sendJson({ type: 'pong' });
      return;
    }
    if (this.config.mode) throw new Error('Terminal input is disabled for this session');
    const resize = value.type === 'resize'
      ? [value.cols, value.rows]
      : Array.isArray(value.resize) ? value.resize : null;
    if (resize) {
      await this.resize(resize[0], resize[1]);
      return;
    }
    if (value.type === 'input' || (value.type === undefined && typeof value.data === 'string')) {
      if (typeof value.data !== 'string' || value.data.length > 256 * 1024) throw new Error('Invalid terminal input');
      this.queueInput(this.encoder.encode(value.data));
      return;
    }
    throw new Error('Unsupported WebSocket message');
  }

  close(normal = false, failureCode = 1011): void {
    if (this.phase === 'closed') return;
    this.phase = 'closed';
    this.connection.close();
    if (this.shellTimer) clearTimeout(this.shellTimer);
    if (this.lifetimeTimer) clearTimeout(this.lifetimeTimer);
    this.lifetimeTimer = null;
    this.shellTimer = null;
    this.inputQueue = [];
    this.queuedBytes = 0;
    this.sftpHandler?.dispose();
    this.sftpHandler = null;
    this.sftpChannel = null;
    this.clearPendingSFTPChannelOpen();
    this.clearPendingProcessChannelOpen();
    this.processChannel = null;
    this.processBuffer = '';
    this.processSnapshotSampler.reset();
    for (const kill of this.pendingProcessKillChannels.values()) {
      if (kill.timeout) clearTimeout(kill.timeout);
    }
    this.pendingProcessKillChannels.clear();
    if (this.systemProbe?.timeout) clearTimeout(this.systemProbe.timeout);
    this.systemProbe = null;
    try { this.sftpWebSocket?.close(normal ? 1000 : 1011, normal ? 'SSH session closed' : 'SSH session failed'); } catch { /* already closed */ }
    this.sftpWebSocket = null;
    try { this.processWebSocket?.close(normal ? 1000 : 1011, normal ? 'SSH session closed' : 'SSH session failed'); } catch { /* already closed */ }
    this.processWebSocket = null;
    this.pendingHostConfirmation?.resolve(false);
    this.pendingHostConfirmation = null;
    try { this.ws.close(normal ? 1000 : failureCode, normal ? 'Session closed' : 'SSH session failed'); } catch { /* already closed */ }
  }

  private async confirmHostKey(fingerprint: string, keyType: string, expectedFingerprint?: string): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (accepted: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (this.pendingHostConfirmation?.fingerprint === fingerprint) this.pendingHostConfirmation = null;
        resolve(accepted);
      };
      const timeout = setTimeout(() => finish(false), 30_000);
      this.pendingHostConfirmation = { fingerprint, resolve: finish };
      // Register the decision handler before notifying the browser.
      this.sendJson({ type: 'host_key', fingerprint, keyType, trusted: false, expectedFingerprint });
    });
  }

  private async handleChannel(channel: SSHChannel, event: SessionChannelEvent): Promise<void> {
    const channelID = channel.getLocalChannelID();
    const { type } = event;
    const isShell = channel === this.shellChannel;
    if (type === 'open') {
      if (isShell) {
        if (this.phase !== 'pty') throw new Error('Unexpected shell channel open confirmation');
        if (this.config.mode === 'exec') {
          this.pendingChannelRequest = 'exec';
          await this.client.sendEncrypted(channel.buildExecRequest(this.config.command!));
        } else {
          this.pendingChannelRequest = 'pty';
          await this.client.sendEncrypted(channel.buildPTYRequest(this.config.cols, this.config.rows, this.config.term));
        }
      } else if (channel === this.systemProbe?.channel) {
        const probe = this.systemProbe;
        if (probe.timeout) { clearTimeout(probe.timeout); probe.timeout = null; }
        if (probe.cancelled) {
          await this.sendAuxiliaryChannelClose(channel);
        } else {
          try {
            const command = this.config.probeExitIp ? JUMP_PROBE_COMMAND : SYSTEM_PROBE_COMMAND;
            await this.client.sendEncrypted(channel.buildExecRequest(command));
            probe.timeout = setTimeout(() => this.expireSystemProbe(probe), SYSTEM_PROBE_TIMEOUT_MS);
          } catch {
            probe.cancelled = true;
            await this.sendAuxiliaryChannelClose(channel);
          }
        }
      } else if (this.pendingProcessKillChannels.has(channelID)) {
        const kill = this.pendingProcessKillChannels.get(channelID)!;
        kill.openConfirmed = true;
        if (kill.timeout) { clearTimeout(kill.timeout); kill.timeout = null; }
        if (kill.cancelled || this.processWebSocket === null) {
          await this.sendAuxiliaryChannelClose(channel);
        } else {
          try {
            // The PID is a validated safe integer (1..2^31-1); interpolation is safe because
            // its decimal representation cannot contain shell metacharacters.
            await this.client.sendEncrypted(channel.buildExecRequest(`kill -TERM ${kill.pid}`));
          } catch (error) {
            this.finalizeProcessKill(kill, error instanceof Error ? error.message : String(error));
            await this.sendAuxiliaryChannelClose(channel);
          }
        }
      } else if (channel === this.sftpChannel && this.sftpHandler && !this.pendingSFTPChannelOpen?.cancelled) {
        try {
          await this.client.sendEncrypted(channel.buildSubsystemRequest('sftp'));
        } catch (error) {
          this.clearPendingSFTPChannelOpen(channel);
          this.sftpHandler.dispose();
          this.sftpHandler = null;
          this.sftpChannel = null;
          await this.sendSFTPChannelClose(channel);
          throw error;
        }
      } else if (channel === this.processChannel && this.processWebSocket && !this.pendingProcessChannelOpen?.cancelled) {
        try {
          await this.client.sendEncrypted(channel.buildExecRequest(PROCESS_MONITOR_COMMAND));
        } catch (error) {
          this.clearPendingProcessChannelOpen(channel);
          this.processChannel = null;
          await this.sendAuxiliaryChannelClose(channel);
          throw error;
        }
      } else {
        // An attachment WebSocket may close while its channel is opening.
        this.clearPendingSFTPChannelOpen(channel);
        this.clearPendingProcessChannelOpen(channel);
        await this.sendAuxiliaryChannelClose(channel);
      }
      return;
    }
    if (type === 'rejected') {
      this.clearPendingSFTPChannelOpen(channel);
      this.clearPendingProcessChannelOpen(channel);
      if (isShell) throw new Error('SSH server rejected the session channel');
      if (channel === this.sftpChannel) {
        this.sftpHandler?.dispose();
        this.sftpHandler = null;
        this.sftpChannel = null;
        this.sendSFTPError('init', 'SSH server rejected the SFTP channel');
      } else if (channel === this.processChannel) {
        this.processChannel = null;
        this.sendProcessError('SSH server rejected the process-monitor channel');
      } else if (channel === this.systemProbe?.channel) {
        this.cleanupSystemProbe(this.systemProbe);
      } else {
        const kill = this.pendingProcessKillChannels.get(channelID);
        if (kill) this.finalizeProcessKill(kill, 'SSH server rejected the kill channel');
      }
      return;
    }
    if (type === 'success' || type === 'failure') {
      this.clearPendingSFTPChannelOpen(channel);
      if (isShell) {
        const pending = this.pendingChannelRequest;
        if (!pending || (pending === 'exec' ? this.phase !== 'pty' : pending !== this.phase)) throw new Error('Unexpected SSH channel request result');
        this.pendingChannelRequest = null;
        if (type === 'failure') throw new Error(`SSH server rejected the ${pending === 'pty' ? 'PTY' : pending} request`);
        if (pending === 'exec') {
          this.phase = 'ready';
          this.sendJson({ type: 'ready' });
          // Noninteractive commands receive EOF immediately, like ssh -n.
          await this.client.sendEncrypted(channel.buildEof());
        } else if (pending === 'pty') {
          this.phase = 'shell';
          this.pendingChannelRequest = 'shell';
          // 超时不能视为成功，否则拒绝 Shell 的主机也会拿到工作台附加通道。
          this.shellTimer = setTimeout(() => this.fail(new Error('SSH shell request timed out'), 'shell_timeout'), 15_000);
          await this.client.sendEncrypted(channel.buildShellRequest());
        } else this.markReady();
      } else if (channel === this.systemProbe?.channel) {
        if (type === 'failure') {
          this.systemProbe.cancelled = true;
          await this.sendAuxiliaryChannelClose(channel);
        }
      } else if (channel === this.sftpChannel && type === 'success') {
        const handler = this.sftpHandler;
        if (handler) {
          void handler.initialize().then((ready) => {
            if (!ready && this.sftpHandler === handler) void this.closeSFTPChannel();
          });
        }
      } else if (channel === this.sftpChannel) {
        this.sftpHandler?.dispose();
        this.sftpHandler = null;
        this.sftpChannel = null;
        this.sendSFTPError('init', 'SSH server rejected the SFTP subsystem');
        await this.sendSFTPChannelClose(channel);
      } else if (channel === this.processChannel) {
        this.clearPendingProcessChannelOpen(channel);
        if (type === 'failure') {
          this.processChannel = null;
          this.sendProcessError('SSH server rejected the top command');
          await this.sendAuxiliaryChannelClose(channel);
        } else {
          this.sendProcessJson({ type: 'process_ready' });
        }
      }
      return;
    }
    if (type === 'data') {
      const output = event.output;
      if (isShell) {
        if (this.config.mode === 'exec') this.sendExecOutput(output, false);
        else this.ws.send(output);
      } else if (channel === this.systemProbe?.channel) {
        this.appendSystemProbeOutput(this.systemProbe, output);
      } else if (channel === this.sftpChannel && this.sftpHandler) {
        try {
          this.sftpHandler.feed(output);
        } catch (error) {
          this.sendSFTPError('protocol', error instanceof Error ? error.message : String(error));
          await this.closeSFTPChannel();
        }
      } else if (channel === this.processChannel) {
        this.consumeProcessOutput(output);
      } else if (this.pendingProcessKillChannels.has(channelID)) {
        this.appendKillOutput(this.pendingProcessKillChannels.get(channelID)!, output, false);
      }
      return;
    }
    if (type === 'stderr') {
      const output = event.output;
      if (isShell) {
        if (this.config.mode === 'exec') this.sendExecOutput(output, true);
        else this.ws.send(output);
      } else if (channel === this.systemProbe?.channel) {
        // 探测命令的 stderr 只代表该功能不可用，不应影响已经建立的终端会话。
      } else if (channel === this.sftpChannel) {
        this.sendSFTPError('protocol', new TextDecoder().decode(output) || 'SFTP channel reported an error');
      } else if (channel === this.processChannel) {
        const message = new TextDecoder().decode(output).trim();
        if (message) this.sendProcessError(message.slice(0, 512));
      } else if (this.pendingProcessKillChannels.has(channelID)) {
        this.appendKillOutput(this.pendingProcessKillChannels.get(channelID)!, output, true);
      }
      return;
    }
    if (isShell && this.config.mode === 'exec') {
      if (type === 'exit-status') this.execExitCode = event.code;
      if (type === 'exit-signal') this.execSignal = event.signal;
    }
    if (type === 'window') {
      if (isShell) void this.flushInput();
      else if (channel === this.sftpChannel) this.sftpHandler?.onWindowAdjust();
      return;
    }
    if (type === 'eof') {
      if (isShell) this.status('remote_eof', 'SSH server finished sending output');
      else if (channel === this.systemProbe?.channel) {
        this.reportSystemProbe(this.systemProbe);
        await this.sendAuxiliaryChannelClose(channel);
      }
      else if (channel === this.sftpChannel) this.sftpHandler?.onClosed();
      else if (channel === this.processChannel) this.flushProcessBuffer();
      return;
    }
    if (type === 'close') {
      if (isShell) {
        if (this.config.mode === 'exec') this.sendJson({ type: 'exec_result', exitCode: this.execExitCode, signal: this.execSignal });
        this.status('session_ended', 'SSH session ended');
        this.close(true);
      } else {
        this.clearPendingSFTPChannelOpen(channel);
        if (channel === this.systemProbe?.channel) {
          this.reportSystemProbe(this.systemProbe);
          this.cleanupSystemProbe(this.systemProbe);
        } else if (channel === this.sftpChannel) {
          this.sftpHandler?.onClosed();
          this.sftpHandler = null;
          this.sftpChannel = null;
        } else if (channel === this.processChannel) {
          this.clearPendingProcessChannelOpen(channel);
          this.flushProcessBuffer();
          this.processChannel = null;
          this.sendProcessError('The process monitor stopped');
        } else {
          const kill = this.pendingProcessKillChannels.get(channelID);
          if (kill) this.finalizeProcessKill(kill);
        }
      }
      return;
    }
  }

  private sendExecOutput(output: Uint8Array, stderr: boolean): void {
    this.execOutputBytes += output.length;
    if (this.execOutputBytes > 16 * 1024 * 1024) throw new Error('Exec output exceeds 16 MiB');
    // Base64 preserves arbitrary bytes and keeps stdout/stderr separate.
    this.sendJson({ type: 'exec_output', stream: stderr ? 'stderr' : 'stdout', data: this.base64(output) });
  }

  private markReady(): void {
    if (this.phase === 'ready' || this.phase === 'closed') return;
    if (this.shellTimer) clearTimeout(this.shellTimer);
    this.shellTimer = null;
    this.pendingChannelRequest = null;
    this.phase = 'ready';
    this.sendJson({
      type: 'ready',
      negotiated: this.client.negotiated,
    });
    this.status('shell_ready', 'Shell is ready');
    if (this.sftpAttachUrl) this.sendJson({ type: 'sftp_attach', url: this.sftpAttachUrl });
    if (this.processAttachUrl) this.sendJson({ type: 'process_attach', url: this.processAttachUrl });
    void this.openSystemProbeChannel().catch(() => undefined);
    void this.flushInput();
  }

  private async openSystemProbeChannel(): Promise<void> {
    if (this.phase !== 'ready' || this.systemProbe) return;
    const { channelID, channel, open } = this.createChannel();
    const probe: PendingSystemProbeChannel = {
      channelID,
      channel,
      timeout: null,
      cancelled: false,
      decoder: new TextDecoder(),
      output: '',
      outputBytes: 0,
      reported: false,
    };
    this.systemProbe = probe;
    try {
      await open();
      if (this.systemProbe === probe) {
        probe.timeout = setTimeout(() => this.expireSystemProbe(probe), SYSTEM_PROBE_TIMEOUT_MS);
      }
    } catch (error) {
      this.cleanupSystemProbe(probe);
      throw error;
    }
  }

  private appendSystemProbeOutput(probe: PendingSystemProbeChannel, output: Uint8Array): void {
    if (probe.cancelled || probe.reported) return;
    if (probe.outputBytes + output.length > SYSTEM_PROBE_MAX_BUFFER_BYTES) {
      probe.cancelled = true;
      void this.sendAuxiliaryChannelClose(probe.channel);
      return;
    }
    probe.outputBytes += output.length;
    probe.output += probe.decoder.decode(output, { stream: true });
  }

  private reportSystemProbe(probe: PendingSystemProbeChannel): void {
    if (probe.cancelled || probe.reported) return;
    probe.reported = true;
    if (probe.timeout) { clearTimeout(probe.timeout); probe.timeout = null; }
    probe.output += probe.decoder.decode();
    const system = parseSystemProbe(probe.output);
    const exitIp = this.config.probeExitIp ? parseExitIp(probe.output) : undefined;
    if (system || exitIp) this.sendJson({ type: 'system_info', system, exitIp });
  }

  private expireSystemProbe(probe: PendingSystemProbeChannel): void {
    if (this.systemProbe !== probe) return;
    probe.timeout = null;
    // 出口服务不可用时，仍保留命令前半段已经返回的系统信息。
    if (this.config.probeExitIp && probe.output) this.reportSystemProbe(probe);
    probe.cancelled = true;
    if (probe.channel.isOpen()) {
      void this.sendAuxiliaryChannelClose(probe.channel);
    } else {
      // 保留 channels 中的协议对象以接住迟到的 open 回复，但立即释放探测缓冲与状态。
      this.systemProbe = null;
    }
  }

  private cleanupSystemProbe(probe: PendingSystemProbeChannel): void {
    if (probe.timeout) clearTimeout(probe.timeout);
    probe.timeout = null;
    if (this.systemProbe === probe) this.systemProbe = null;
  }

  setSFTPAttachUrl(url: string): void {
    if (!/^\/api\/sftp\?/.test(url)) throw new Error('Invalid SFTP attach URL');
    this.sftpAttachUrl = url;
  }

  setProcessAttachUrl(url: string): void {
    if (!/^\/api\/processes\?/.test(url)) throw new Error('Invalid process attach URL');
    this.processAttachUrl = url;
  }

  attachProcessWebSocket(ws: WebSocket): void {
    if (this.phase === 'closed' || this.processWebSocket) {
      try { ws.close(1008, 'Process monitor is unavailable'); } catch { /* already closed */ }
      return;
    }
    this.processWebSocket = ws;
  }

  detachProcessWebSocket(ws: WebSocket): void {
    if (this.processWebSocket !== ws) return;
    this.processWebSocket = null;
    void this.closeProcessChannel();
    // Outstanding kill requests cannot deliver their result back without the monitor socket;
    // close them so the server releases the SSH channels.
    for (const kill of [...this.pendingProcessKillChannels.values()]) {
      kill.cancelled = true;
      if (kill.timeout) { clearTimeout(kill.timeout); kill.timeout = null; }
      if (kill.openConfirmed) {
        if (kill.channel.isOpen() && !kill.channel.hasSentClose()) void this.sendAuxiliaryChannelClose(kill.channel);
        this.finalizeProcessKill(kill, 'Process monitor disconnected');
      }
      // 尚未确认的通道等远端回复后再关闭，避免迟到的确认被误判为未知通道。
    }
  }

  async handleProcessClientMessage(message: string | ArrayBuffer): Promise<void> {
    if (this.phase === 'closed' || !this.processWebSocket) return;
    if (message instanceof ArrayBuffer || message.length > 4096) throw new Error('Invalid process-monitor message');
    let decoded: unknown;
    try { decoded = JSON.parse(message); } catch { throw new Error('Invalid process-monitor JSON'); }
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) throw new Error('Invalid process-monitor message');
    const value = decoded as Record<string, unknown>;
    if (value.type === 'ping') { this.sendProcessJson({ type: 'pong' }); return; }
    if (value.type === 'process_start') { await this.openProcessChannel(); return; }
    if (value.type === 'process_stop') { await this.closeProcessChannel(); return; }
    if (value.type === 'process_kill') {
      const pid = value.pid;
      if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || pid > 2_147_483_647) {
        throw new Error('Invalid process-kill request: PID out of range');
      }
      const requestId = value.requestId;
      if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > 64) {
        throw new Error('Invalid process-kill request: requestId is missing or too long');
      }
      await this.openProcessKillChannel(pid, requestId);
      return;
    }
    throw new Error('Unsupported process-monitor message');
  }

  private async openProcessKillChannel(pid: number, requestId: string): Promise<void> {
    if (!this.processWebSocket) throw new Error('Process-monitor WebSocket is not attached');
    if (this.phase !== 'ready') throw new Error('SSH connection is not ready');
    const { channelID, channel, open } = this.createChannel();
    const pending: PendingProcessKillChannel = {
      channelID,
      channel,
      requestId,
      pid,
      timeout: null,
      cancelled: false,
      openConfirmed: false,
      stdoutDecoder: new TextDecoder(),
      stderrDecoder: new TextDecoder(),
      stdout: '',
      stderr: '',
      stdoutBytes: 0,
      stderrBytes: 0,
      finalized: false,
    };
    this.pendingProcessKillChannels.set(channelID, pending);
    try {
      await open();
      pending.timeout = setTimeout(() => this.expirePendingProcessKill(pending), PROCESS_KILL_CHANNEL_OPEN_TIMEOUT_MS);
    } catch (error) {
      this.clearPendingProcessKill(channel);
      this.pendingProcessKillChannels.delete(channelID);
      throw error;
    }
  }

  private async openProcessChannel(): Promise<void> {
    if (!this.processWebSocket) throw new Error('Process-monitor WebSocket is not attached');
    if (this.phase !== 'ready') throw new Error('SSH connection is not ready');
    if (this.pendingProcessChannelOpen?.cancelled) throw new Error('The previous process channel is still closing');
    if (this.processChannel) {
      this.sendProcessJson({ type: 'process_ready' });
      return;
    }
    const { channelID, channel, open } = this.createChannel();
    const pending: PendingProcessChannelOpen = { channelID, channel, timeout: null, cancelled: false };
    this.processChannel = channel;
    this.processBuffer = '';
    this.processDecoder = new TextDecoder();
    this.processSnapshotSampler.reset();
    this.pendingProcessChannelOpen = pending;
    try {
      await open();
      if (this.pendingProcessChannelOpen === pending) {
        pending.timeout = setTimeout(() => this.expirePendingProcessChannelOpen(pending), PROCESS_CHANNEL_OPEN_TIMEOUT_MS);
      }
    } catch (error) {
      this.clearPendingProcessChannelOpen(channel);
      this.processChannel = null;
      throw error;
    }
  }

  private async closeProcessChannel(): Promise<void> {
    const channel = this.processChannel;
    const pending = this.pendingProcessChannelOpen;
    if (pending?.channel === channel) pending.cancelled = true;
    this.processChannel = null;
    this.processBuffer = '';
    this.processSnapshotSampler.reset();
    if (!channel?.isOpen()) return;
    await this.sendAuxiliaryChannelClose(channel);
  }

  private consumeProcessOutput(data: Uint8Array): void {
    this.processBuffer += this.processDecoder.decode(data, { stream: true });
    if (this.processBuffer.length > PROCESS_MAX_BUFFER_BYTES) {
      const marker = this.processBuffer.lastIndexOf(PROCESS_SNAPSHOT_MARKER);
      this.processBuffer = marker >= 0
        ? this.processBuffer.slice(marker)
        : retainTrailingMarkerPrefix(this.processBuffer, PROCESS_SNAPSHOT_MARKER);
      this.sendProcessError('Process snapshot exceeded the buffer limit');
      return;
    }
    while (true) {
      const first = this.processBuffer.indexOf(PROCESS_SNAPSHOT_MARKER);
      if (first < 0) {
        this.processBuffer = retainTrailingMarkerPrefix(this.processBuffer, PROCESS_SNAPSHOT_MARKER);
        return;
      }
      if (first > 0) this.processBuffer = this.processBuffer.slice(first);
      const next = this.processBuffer.indexOf(PROCESS_SNAPSHOT_MARKER, PROCESS_SNAPSHOT_MARKER.length);
      if (next < 0) return;
      this.emitProcessSnapshot(this.processBuffer.slice(PROCESS_SNAPSHOT_MARKER.length, next));
      this.processBuffer = this.processBuffer.slice(next);
    }
  }

  private flushProcessBuffer(): void {
    this.processBuffer += this.processDecoder.decode();
    const marker = this.processBuffer.lastIndexOf(PROCESS_SNAPSHOT_MARKER);
    if (marker >= 0) this.emitProcessSnapshot(this.processBuffer.slice(marker + PROCESS_SNAPSHOT_MARKER.length));
    this.processBuffer = '';
    this.processDecoder = new TextDecoder();
  }

  private emitProcessSnapshot(raw: string): void {
    const snapshot = this.processSnapshotSampler.parse(raw);
    if (snapshot) this.sendProcessJson({ type: 'process_snapshot', ...snapshot });
  }

  private expirePendingProcessChannelOpen(expected: PendingProcessChannelOpen): void {
    if (this.pendingProcessChannelOpen !== expected) return;
    this.pendingProcessChannelOpen = null;
    expected.timeout = null;
    expected.cancelled = true;
    if (this.processChannel === expected.channel) this.processChannel = null;
    this.sendProcessError('Timed out opening the process-monitor channel');
    if (expected.channel.isOpen()) void this.sendAuxiliaryChannelClose(expected.channel);
    try { this.processWebSocket?.close(1011, 'Process channel setup timed out'); } catch { /* already closed */ }
  }

  private clearPendingProcessChannelOpen(channel?: SSHChannel): void {
    const pending = this.pendingProcessChannelOpen;
    if (!pending || (channel && pending.channel !== channel)) return;
    if (pending.timeout) clearTimeout(pending.timeout);
    pending.timeout = null;
    this.pendingProcessChannelOpen = null;
  }

  private appendKillOutput(kill: PendingProcessKillChannel, output: Uint8Array, isStderr: boolean): void {
    if (kill.finalized) return;
    const maxRemaining = PROCESS_KILL_MAX_BUFFER_BYTES - (isStderr ? kill.stderrBytes : kill.stdoutBytes);
    if (maxRemaining <= 0) return;
    // Limit input before decoding to prevent large transient string allocations
    // from oversized SSH DATA / EXTENDED_DATA frames.
    const input = output.length > maxRemaining ? output.subarray(0, maxRemaining) : output;
    const text = (isStderr ? kill.stderrDecoder : kill.stdoutDecoder).decode(input, { stream: true });
    if (!text) return;
    if (isStderr) {
      kill.stderr += text;
      kill.stderrBytes += input.length;
    } else {
      kill.stdout += text;
      kill.stdoutBytes += input.length;
    }
  }

  private finalizeProcessKill(kill: PendingProcessKillChannel, errorMessage?: string): void {
    if (kill.timeout) { clearTimeout(kill.timeout); kill.timeout = null; }
    const firstFinalize = !kill.finalized;
    kill.finalized = true;
    // Always release channel tracking, even on repeat calls. This lets paths that
    // mark `finalized` manually (e.g. expirePendingProcessKill) defer the actual
    // cleanup to the eventual CHANNEL_OPEN_CONFIRMATION → CHANNEL_CLOSE → finalize
    // cycle without leaking the entries.
    this.pendingProcessKillChannels.delete(kill.channelID);
    if (!firstFinalize) return;
    // First-time finalization: flush any buffered decoder tail and deliver the
    // result to the process monitor. Repeat calls are no-ops for the result but
    // still release the channel tracking above.
    const stdoutTail = kill.stdoutDecoder.decode();
    if (stdoutTail) {
      const remaining = PROCESS_KILL_MAX_BUFFER_BYTES - kill.stdoutBytes;
      if (remaining > 0) {
        const slice = stdoutTail.length > remaining ? stdoutTail.slice(0, remaining) : stdoutTail;
        kill.stdout += slice;
        kill.stdoutBytes += slice.length;
      }
    }
    const stderrTail = kill.stderrDecoder.decode();
    if (stderrTail) {
      const remaining = PROCESS_KILL_MAX_BUFFER_BYTES - kill.stderrBytes;
      if (remaining > 0) {
        const slice = stderrTail.length > remaining ? stderrTail.slice(0, remaining) : stderrTail;
        kill.stderr += slice;
        kill.stderrBytes += slice.length;
      }
    }
    const stdout = kill.stdout;
    const stderr = errorMessage ?? kill.stderr;
    const ok = errorMessage === undefined && stderr.trim() === '';
    // The SSH RFC exposes the exit code via a server-sent channel request before close; this
    // session does not currently decode that request, so we cannot report the real status here.
    // Surface "null" so the client knows we fell back to the stderr heuristic.
    const exitStatus: number | null = null;
    this.sendProcessJson({
      type: 'process_kill_result',
      pid: kill.pid,
      requestId: kill.requestId,
      ok,
      exitStatus,
      stdout,
      stderr,
    });
  }

  private clearPendingProcessKill(channel?: SSHChannel): void {
    if (!channel) return;
    const kill = this.pendingProcessKillChannels.get(channel.getLocalChannelID());
    if (!kill || kill.channel !== channel) return;
    if (kill.timeout) { clearTimeout(kill.timeout); kill.timeout = null; }
    kill.cancelled = true;
  }

  private expirePendingProcessKill(expected: PendingProcessKillChannel): void {
    const current = this.pendingProcessKillChannels.get(expected.channelID);
    if (current !== expected) return;
    expected.timeout = null;
    expected.cancelled = true;
    // 超时先回报，协议层保留通道直到远端拒绝或完成关闭握手。
    if (expected.finalized) return;
    expected.finalized = true;
    this.sendProcessJson({
      type: 'process_kill_result',
      pid: expected.pid,
      requestId: expected.requestId,
      ok: false,
      exitStatus: null,
      stdout: '',
      stderr: 'Timed out opening the kill channel',
    });
    this.pendingProcessKillChannels.delete(expected.channelID);
    if (expected.channel.isOpen()) void this.sendAuxiliaryChannelClose(expected.channel);
  }

  private sendProcessJson(value: unknown): void {
    if (this.processWebSocket?.readyState === WebSocket.OPEN) this.processWebSocket.send(JSON.stringify(value));
  }

  private sendProcessError(message: string): void {
    this.sendProcessJson({ type: 'process_error', message });
  }

  attachSFTPWebSocket(ws: WebSocket): void {
    if (this.phase === 'closed' || this.sftpWebSocket) {
      try { ws.close(1008, 'SFTP connection is unavailable'); } catch { /* already closed */ }
      return;
    }
    this.sftpWebSocket = ws;
  }

  detachSFTPWebSocket(ws: WebSocket): void {
    if (this.sftpWebSocket !== ws) return;
    this.sftpWebSocket = null;
    void this.closeSFTPChannel();
  }

  async handleSFTPClientMessage(message: string | ArrayBuffer): Promise<void> {
    if (this.phase === 'closed' || !this.sftpWebSocket) return;
    if (message instanceof ArrayBuffer) {
      if (message.byteLength === 0 || message.byteLength > 64 * 1024) {
        this.sendSFTPError('upload', 'Invalid upload chunk');
        return;
      }
      if (this.sftpQueuedUploadBytes + message.byteLength > MAX_QUEUED_SFTP_UPLOAD) {
        this.sendSFTPError('upload', 'Upload queue limit exceeded');
        return;
      }
      const chunk = new Uint8Array(message);
      this.sftpQueuedUploadBytes += chunk.byteLength;
      await this.queueSFTPTask('upload', undefined, async () => {
        try {
          if (!this.sftpHandler) throw new Error('SFTP is not initialized');
          await this.sftpHandler.uploadChunk(chunk);
        } finally {
          this.sftpQueuedUploadBytes = Math.max(0, this.sftpQueuedUploadBytes - chunk.byteLength);
        }
      });
      return;
    }
    if (message.length > 16 * 1024) {
      this.sendSFTPError('protocol', 'SFTP control message is too large');
      return;
    }
    let value: Record<string, unknown>;
    try {
      const parsed = JSON.parse(message) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
      value = parsed as Record<string, unknown>;
    } catch {
      this.sendSFTPError('protocol', 'Invalid SFTP control message');
      return;
    }
    if (value.type === 'ping') { this.sendSFTPJson({ type: 'pong' }); return; }
    if (value.type === 'sftp_download_cancel') {
      try {
        const requestId = this.requestId(value.requestId);
        if (!this.sftpHandler) throw new Error('SFTP is not initialized');
        this.sftpHandler.cancelDownload(requestId);
      } catch (error) {
        this.sendSFTPError('download', error instanceof Error ? error.message : String(error));
      }
      return;
    }
    const operation = typeof value.type === 'string' ? value.type.replace(/^sftp_/, '') : 'protocol';
    await this.queueSFTPTask(operation, this.requestId(value.requestId, false), () => this.handleSFTPControl(value));
  }

  private async handleSFTPControl(value: Record<string, unknown>): Promise<void> {
    const type = typeof value.type === 'string' ? value.type : '';
    if (type === 'sftp_close') { await this.closeSFTPChannel(); return; }
    if (this.phase !== 'ready') throw new Error('SSH connection is not ready');
    if (type === 'sftp_init') {
      await this.openSFTPChannel();
      return;
    }
    if (!this.sftpHandler) throw new Error('SFTP is not initialized');
    const requestId = this.requestId(value.requestId);
    if (type === 'sftp_list') return this.sftpHandler.list(requestId, this.path(value.path));
    if (type === 'sftp_read_text') return this.sftpHandler.readText(requestId, this.path(value.path));
    if (type === 'sftp_download') return this.sftpHandler.download(requestId, this.path(value.path));
    if (type === 'sftp_upload_start') {
      if (typeof value.size !== 'number') throw new Error('Invalid upload size');
      if (typeof value.overwrite !== 'boolean') throw new Error('Invalid upload overwrite option');
      const expectedMtime = value.expectedMtime;
      if (expectedMtime !== undefined && expectedMtime !== null
        && (typeof expectedMtime !== 'number' || !Number.isSafeInteger(expectedMtime) || expectedMtime < 0)) {
        throw new Error('Invalid expected modification time');
      }
      return this.sftpHandler.startUpload(requestId, this.path(value.path), value.size, value.overwrite, expectedMtime);
    }
    if (type === 'sftp_upload_end') return this.sftpHandler.finishUpload(requestId);
    if (type === 'sftp_upload_cancel') return this.sftpHandler.cancelUpload(requestId);
    if (type === 'sftp_delete') return this.sftpHandler.remove(requestId, this.path(value.path), false);
    if (type === 'sftp_rmdir') return this.sftpHandler.remove(requestId, this.path(value.path), true);
    if (type === 'sftp_mkdir') return this.sftpHandler.mkdir(requestId, this.path(value.path));
    if (type === 'sftp_rename') return this.sftpHandler.rename(requestId, this.path(value.oldPath), this.path(value.newPath));
    throw new Error('Unsupported SFTP control message');
  }

  private async openSFTPChannel(): Promise<void> {
    if (!this.sftpWebSocket) throw new Error('SFTP WebSocket is not attached');
    if (this.pendingSFTPChannelOpen?.cancelled) throw new Error('The previous SFTP channel is still closing');
    if (this.sftpHandler) {
      if (this.sftpHandler.isReady()) this.sftpHandler.announceReady();
      else this.sendSFTPError('init', 'SFTP initialization is already in progress');
      return;
    }
    const { channelID, channel, open } = this.createChannel();
    this.sftpChannel = channel;
    this.sftpHandler = new SFTPHandler(
      channel,
      (target, chunk) => this.client.sendChannelData(target, chunk),
      (message) => this.sendSFTPJson(message),
      (data) => this.sendSFTPBinary(data),
    );
    const pending: PendingSFTPChannelOpen = {
      channelID,
      channel,
      cancelled: false,
      timeout: null,
    };
    this.pendingSFTPChannelOpen = pending;
    try {
      await open();
      if (this.pendingSFTPChannelOpen === pending) {
        pending.timeout = setTimeout(() => this.expirePendingSFTPChannelOpen(pending), SFTP_CHANNEL_OPEN_TIMEOUT_MS);
      }
    } catch (error) {
      this.clearPendingSFTPChannelOpen(channel);
      this.sftpHandler.dispose();
      this.sftpHandler = null;
      this.sftpChannel = null;
      throw error;
    }
  }

  private async closeSFTPChannel(): Promise<void> {
    const handler = this.sftpHandler;
    if (!handler) return;
    const channel = this.sftpChannel;
    const pending = this.pendingSFTPChannelOpen;
    if (pending?.channel === channel) pending.cancelled = true;
    this.sftpHandler = null;
    this.sftpChannel = null;
    handler.dispose();
    if (!channel) return;
    if (!channel.isOpen()) return;
    await this.sendSFTPChannelClose(channel);
  }

  private async queueSFTPTask(operation: string, requestId: string | undefined, task: () => Promise<void>): Promise<void> {
    const run = this.sftpTaskChain.then(task);
    const handled = run.catch((error) => {
      this.sendSFTPError(operation, error instanceof Error ? error.message : String(error), requestId);
    });
    this.sftpTaskChain = handled;
    await handled;
  }

  private expirePendingSFTPChannelOpen(expected: PendingSFTPChannelOpen): void {
    if (this.pendingSFTPChannelOpen !== expected) return;
    this.pendingSFTPChannelOpen = null;
    expected.timeout = null;
    expected.cancelled = true;
    if (this.sftpChannel === expected.channel) {
      this.sftpHandler?.dispose();
      this.sftpHandler = null;
      this.sftpChannel = null;
    }
    this.sendSFTPError('init', 'Timed out opening the SFTP channel');
    if (expected.channel.isOpen()) void this.sendSFTPChannelClose(expected.channel);
    try { this.sftpWebSocket?.close(1011, 'SFTP channel setup timed out'); } catch { /* already closed */ }
  }

  private async sendSFTPChannelClose(channel: SSHChannel): Promise<void> {
    await this.sendAuxiliaryChannelClose(channel);
  }

  private async sendAuxiliaryChannelClose(channel: SSHChannel): Promise<void> {
    if (!channel.isOpen() || channel.hasSentClose()) return;
    try {
      await this.client.sendEncrypted(channel.buildEof());
      await this.client.sendEncrypted(channel.buildClose());
    } catch { /* The SSH session may already be closing. */ }
  }

  private clearPendingSFTPChannelOpen(channel?: SSHChannel): void {
    const pending = this.pendingSFTPChannelOpen;
    if (!pending || (channel && pending.channel !== channel)) return;
    if (pending.timeout) clearTimeout(pending.timeout);
    pending.timeout = null;
    this.pendingSFTPChannelOpen = null;
  }

  private requestId(value: unknown): string;
  private requestId(value: unknown, required: true): string;
  private requestId(value: unknown, required: false): string | undefined;
  private requestId(value: unknown, required = true): string | undefined {
    if (typeof value === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(value)) return value;
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
    if (!required) return undefined;
    throw new Error('Invalid SFTP request identifier');
  }

  private path(value: unknown): string {
    if (typeof value !== 'string') throw new Error('Invalid remote path');
    return value;
  }

  private sendSFTPJson(value: unknown): void {
    if (this.sftpWebSocket?.readyState === WebSocket.OPEN) this.sftpWebSocket.send(JSON.stringify(value));
  }

  private sendSFTPBinary(data: Uint8Array): void {
    if (this.sftpWebSocket?.readyState === WebSocket.OPEN) this.sftpWebSocket.send(data);
  }

  private sendSFTPError(operation: string, message: string, requestId?: string): void {
    this.sendSFTPJson({ type: 'sftp_error', operation, message, requestId });
  }

  private queueInput(data: Uint8Array): void {
    if (data.length === 0) return;
    if (this.phase !== 'ready') throw new Error('Terminal is not ready');
    if (this.queuedBytes + data.length > MAX_QUEUED_INPUT) throw new Error('Terminal input queue limit exceeded');
    this.inputQueue.push(data);
    this.queuedBytes += data.length;
    void this.flushInput();
  }

  private async flushInput(): Promise<void> {
    if (this.flushingInput || this.phase !== 'ready') return;
    this.flushingInput = true;
    try {
      while (this.inputQueue.length > 0 && this.phase === 'ready') {
        const first = this.inputQueue[0];
        const chunk = this.shellChannel.takeChannelDataChunk(first, this.queueHeadOffset);
        if (!chunk) return;
        await this.client.sendChannelData(this.shellChannel, chunk);
        this.queueHeadOffset += chunk.bytesConsumed;
        this.queuedBytes -= chunk.bytesConsumed;
        if (this.queueHeadOffset === first.length) {
          this.inputQueue.shift();
          this.queueHeadOffset = 0;
        }
      }
    } finally {
      this.flushingInput = false;
    }
  }

  private async resize(cols: unknown, rows: unknown): Promise<void> {
    if (typeof cols !== 'number' || typeof rows !== 'number' || !Number.isInteger(cols) || !Number.isInteger(rows) || cols < 10 || cols > 1000 || rows < 5 || rows > 1000) throw new Error('Invalid terminal size');
    if (this.phase === 'ready') await this.client.sendEncrypted(this.shellChannel.buildWindowChange(cols, rows));
  }

  private base64(bytes: Uint8Array): string {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/=+$/, '');
  }

  private status(event: string, message: string): void { this.sendJson({ type: 'status', event, message }); }
  private sendJson(value: unknown): void { if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(value)); }
  private fail(error: unknown, event: string): void {
    if (this.phase === 'closed') return;
    const message = error instanceof Error ? error.message : String(error);
    const retryable = !(error instanceof SSHAuthDefectError || error instanceof SSHKeyExchangeError);
    this.sendJson({ type: 'error', event, message, ...(retryable ? {} : { retryable: false }) });
    this.close(false, retryable ? 1011 : 4001);
  }
}
