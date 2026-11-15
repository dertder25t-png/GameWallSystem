'use strict';
// The wall's link to paired phones. It only ever dials OUT: one WebSocket to Supabase
// Realtime, joined to two secret topics.
//   command topic: signed commands from the relay function (HMAC-SHA256 with this
//                  wall's key). Unsigned, stale (>2 min) or replayed messages are dropped.
//   state topic:   wall state this wall publishes for paired phones, plus a presence
//                  entry so phones can show "online".
// Same protocol as the Windows host's CloudBridge.cs.

const crypto = require('crypto');
const { EventEmitter } = require('events');

const CloudConfig = {
  agentVersion: 'host-0.2',
  supabaseUrl: 'https://lilemnoqfikkrykkrrpt.supabase.co',
  // Public (anon) key: safe to ship.
  publicKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImxpbGVtbm9xZmlra3J5a2tycnB0Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTA3Nzg0NzksImV4cCI6MjEwNjM1NDQ3OX0.cEblqDweXieJ1HHsnr_6Jh6u8pnSV5Z9C7x1rVqWsEQ',
  get functionUrl() { return this.supabaseUrl.replace(/\/+$/, '') + '/functions/v1/wall'; },
  get realtimeUrl() {
    return this.supabaseUrl.replace(/\/+$/, '').replace(/^http/, 'ws')
      + '/realtime/v1/websocket?apikey=' + encodeURIComponent(this.publicKey) + '&vsn=1.0.0';
  },
};

const MAX_CLOCK_SKEW_MS = 2 * 60_000;
const STABLE_CONNECTION_MS = 60_000;

class CloudCallError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/**
 * Checks the relay's HMAC over "ts.nonce.command", rejects stale or replayed messages,
 * and parses the command. Returns null for anything that fails.
 * `seenNonces` is a Map(nonce -> time) owned by the caller.
 */
function verifyAndParse(signed, signKeyB64, now, seenNonces) {
  try {
    if (!signKeyB64 || !signed || typeof signed !== 'object') return null;
    const { c, n, s, ts } = signed;
    if (typeof c !== 'string' || typeof n !== 'string' || typeof s !== 'string' || !Number.isFinite(ts)) return null;

    const expected = crypto.createHmac('sha256', Buffer.from(signKeyB64, 'base64')).update(`${ts}.${n}.${c}`).digest();
    const given = Buffer.from(s, 'base64');
    if (given.length !== expected.length || !crypto.timingSafeEqual(expected, given)) return null;
    if (Math.abs(now - ts) > MAX_CLOCK_SKEW_MS) return null;

    for (const [nonce, at] of seenNonces) if (now - at > 2 * MAX_CLOCK_SKEW_MS) seenNonces.delete(nonce);
    if (seenNonces.has(n)) return null;
    seenNonces.set(n, now);

    const command = JSON.parse(c);
    return command && typeof command === 'object' && !Array.isArray(command) ? command : null;
  } catch (_) {
    return null;
  }
}

/**
 * Events: 'command' (cmd), 'paired' (name), 'clientJoined', 'status' (state, message),
 *         'online' (the link just came up).
 */
class CloudBridge extends EventEmitter {
  /**
   * @param store AgentStore
   * @param options { WebSocket, fetch, wsUrl, heartbeatMs, silenceLimitMs } (overridable for tests)
   */
  constructor(store, options = {}) {
    super();
    this.store = store;
    this.WebSocket = options.WebSocket || require('ws');
    this.fetch = options.fetch || globalThis.fetch;
    this.wsUrl = options.wsUrl || (() => CloudConfig.realtimeUrl);
    this.heartbeatMs = options.heartbeatMs ?? 25_000;
    // With nothing received for this long the link is treated as dead, even if the
    // socket still looks open (after sleep, or a Wi-Fi change).
    this.silenceLimitMs = options.silenceLimitMs ?? 60_000;
    this.state = 'offline';
    this.statusMessage = 'Starting';
    this.socket = null;
    this.stateJoined = false;
    this.stateJoinRef = null;
    this.ref = 0;
    this.stopped = false;
    this.seenNonces = new Map();
    this.cloudClients = new Map();
    this.registering = null;
  }

  start() {
    if (!this.running) this.running = this.run();
  }

  dispose() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    if (this.wakeRetry) this.wakeRetry();
    this.restartConnection();
  }

  getClientNames() {
    const cutoff = Date.now() - 15 * 60_000;
    for (const [name, at] of this.cloudClients) if (at < cutoff) this.cloudClients.delete(name);
    return [...this.cloudClients.keys()].map(name => `${name} (phone)`);
  }

  // ------------------------------------------------------------------ relay calls

  async call(body) {
    const res = await this.fetch(CloudConfig.functionUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', apikey: CloudConfig.publicKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    let data = null;
    try { data = await res.json(); } catch (_) {}
    if (!res.ok) throw new CloudCallError(res.status, data?.error || `HTTP ${res.status}`);
    return data || {};
  }

  deviceAuth(op, extra = {}) {
    const s = this.store.settings;
    return {
      op, deviceId: s.deviceId, deviceSecret: this.store.unprotect(s.deviceSecretProtected),
      version: CloudConfig.agentVersion, ...extra,
    };
  }

  ensureRegistered() {
    // One registration at a time, however many callers ask.
    this.registering ??= this.registerIfNeeded().finally(() => { this.registering = null; });
    return this.registering;
  }

  async registerIfNeeded() {
    if (this.store.hasIdentity) return;
    this.setStatus('registering', 'Registering this computer');
    const s = this.store.settings;
    const result = await this.call({ op: 'register', name: s.deviceName, version: CloudConfig.agentVersion });
    s.deviceId = result.deviceId;
    s.deviceSecretProtected = this.store.protect(result.deviceSecret);
    s.signKeyProtected = this.store.protect(result.signKey);
    s.commandTopic = result.commandTopic;
    s.stateTopic = result.stateTopic;
    this.store.save();
  }

  /** A device call that starts over with a new identity if the server forgot this wall. */
  async deviceCall(op, extra) {
    await this.ensureRegistered();
    try {
      return await this.call(this.deviceAuth(op, extra));
    } catch (err) {
      if (!(err instanceof CloudCallError) || (err.status !== 401 && err.status !== 404)) throw err;
      this.store.resetIdentity();
      await this.ensureRegistered();
      this.restartConnection();
      return this.call(this.deviceAuth(op, extra));
    }
  }

  /** A fresh 6-digit pairing code (valid 10 minutes). */
  async requestPairingCode() {
    const result = await this.deviceCall('code');
    return { code: result.code, expiresAt: result.expiresAt };
  }

  async getPairedPhones() {
    const result = await this.deviceCall('device_info');
    return (result.phones || []).map(p => p?.name || 'Phone');
  }

  async forgetAllPhones() {
    await this.deviceCall('forget_phones');
    this.cloudClients.clear();
  }

  /** Sends this wall's shared settings to the cloud copy and returns the merged result. */
  async syncShared(doc) {
    const result = await this.deviceCall('shared_sync', { doc });
    return result.doc || {};
  }

  restartConnection() {
    try { this.socket?.terminate(); } catch (_) {}
  }

  // ------------------------------------------------------------------ realtime link

  async run() {
    let attempt = 0;
    while (!this.stopped) {
      this.onlineSince = null;
      try {
        await this.ensureRegistered();
        await this.connectAndListen();
      } catch (err) {
        this.setStatus('offline', `Offline: ${err.message}`);
      }
      if (this.stopped) break;
      // Only a connection that actually stayed up resets the delay.
      if (this.onlineSince && Date.now() - this.onlineSince >= STABLE_CONNECTION_MS) attempt = 0;
      attempt++;
      const delay = Math.min(30, 2 ** Math.min(attempt, 5));
      this.setStatus('offline', `Reconnecting in ${delay}s`);
      await new Promise(resolve => {
        this.wakeRetry = resolve;
        this.retryTimer = setTimeout(resolve, delay * 1000);
      });
    }
    this.setStatus('offline', 'Stopped');
  }

  connectAndListen() {
    return new Promise((resolve, reject) => {
      this.setStatus('connecting', 'Connecting');
      const s = this.store.settings;
      const cmdTopic = 'realtime:' + s.commandTopic;
      const stateTopic = 'realtime:' + s.stateTopic;
      const socket = new this.WebSocket(this.wsUrl());
      this.socket = socket;
      this.stateJoined = false;
      let cmdJoined = false;
      let lastReceived = Date.now();
      let heartbeat = null;
      let settled = false;

      const finish = error => {
        if (settled) return;
        settled = true;
        clearInterval(heartbeat);
        this.stateJoined = false;
        if (this.socket === socket) this.socket = null;
        try { socket.terminate(); } catch (_) {}
        if (this.state === 'online') this.setStatus('offline', 'Connection lost');
        if (error) reject(error); else resolve();
      };

      const cmdJoinRef = this.nextRef();
      this.stateJoinRef = this.nextRef();

      socket.on('open', () => {
        lastReceived = Date.now();
        this.sendFrame({ topic: cmdTopic, event: 'phx_join', payload: joinPayload(''), ref: cmdJoinRef, join_ref: cmdJoinRef });
        this.sendFrame({ topic: stateTopic, event: 'phx_join', payload: joinPayload('agent'), ref: this.stateJoinRef, join_ref: this.stateJoinRef });
        heartbeat = setInterval(() => {
          if (Date.now() - lastReceived > this.silenceLimitMs) { finish(new Error('Connection went silent')); return; }
          this.sendFrame({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: this.nextRef() });
        }, this.heartbeatMs);
      });

      socket.on('message', data => {
        lastReceived = Date.now();
        let frame;
        try { frame = JSON.parse(data.toString()); } catch (_) { return; }
        if (!frame || typeof frame !== 'object') return;
        const { topic, event, payload } = frame;

        if (event === 'phx_reply') {
          const ok = payload?.status === 'ok';
          if (frame.ref === cmdJoinRef) {
            if (!ok) return finish(new Error('Command channel join refused'));
            cmdJoined = true;
          } else if (frame.ref === this.stateJoinRef) {
            if (!ok) return finish(new Error('State channel join refused'));
            this.stateJoined = true;
            this.trackPresence();
          }
          if (cmdJoined && this.stateJoined && this.state !== 'online') {
            this.onlineSince = Date.now();
            this.setStatus('online', 'Online');
            this.emit('online');
            this.emit('clientJoined');
          }
        } else if (event === 'phx_error' || event === 'phx_close') {
          if (topic === cmdTopic || topic === stateTopic) finish(new Error(`Channel closed by server (${event})`));
        } else if (event === 'broadcast' && topic === cmdTopic && payload) {
          this.handleBroadcast(payload);
        }
      });

      socket.on('close', () => finish(null));
      socket.on('error', err => finish(err));
    });
  }

  trackPresence() {
    const s = this.store.settings;
    this.sendFrame({
      topic: 'realtime:' + s.stateTopic, event: 'presence',
      payload: { type: 'presence', event: 'track', payload: { role: 'agent', name: s.deviceName, version: CloudConfig.agentVersion, since: new Date().toISOString() } },
      ref: this.nextRef(), join_ref: this.stateJoinRef,
    });
  }

  /** Publishes a state message (wallState, displays, slotHealth, shared, notice...) to paired phones. */
  publish(message) {
    if (!this.stateJoined) return;
    this.sendFrame({
      topic: 'realtime:' + this.store.settings.stateTopic, event: 'broadcast',
      payload: { type: 'broadcast', event: 'state', payload: message },
      ref: this.nextRef(), join_ref: this.stateJoinRef,
    });
  }

  sendFrame(frame) {
    const socket = this.socket;
    if (!socket || socket.readyState !== 1) return;
    try { socket.send(JSON.stringify(frame)); } catch (_) { /* the close handler reconnects */ }
  }

  nextRef() { return String(++this.ref); }

  // ------------------------------------------------------------------ signed commands

  handleBroadcast(payload) {
    if (payload.event !== 'cmd' || !payload.payload) return;
    const signKey = this.store.unprotect(this.store.settings.signKeyProtected);
    const command = verifyAndParse(payload.payload, signKey, Date.now(), this.seenNonces);
    if (!command || typeof command.action !== 'string') return;

    const from = String(command.from || command.name || 'Phone').trim() || 'Phone';
    this.cloudClients.set(from, Date.now());
    command.viaCloud = true;
    switch (command.action) {
      case 'paired':
        this.emit('paired', command.name || from);
        this.emit('clientJoined');
        break;
      case 'hello':
        this.emit('clientJoined');
        break;
      default:
        this.emit('command', command);
    }
  }

  setStatus(state, message) {
    this.state = state;
    this.statusMessage = message;
    this.emit('status', state, message);
  }
}

function joinPayload(presenceKey) {
  return {
    config: {
      broadcast: { ack: false, self: false },
      presence: { key: presenceKey },
      postgres_changes: [],
      private: false,
    },
  };
}

module.exports = { CloudBridge, CloudConfig, CloudCallError, verifyAndParse };
