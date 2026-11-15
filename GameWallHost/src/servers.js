'use strict';
// The two local servers the wall runs for remotes on this computer / home network:
//   :5050  the remote page itself (GameWallControlServer/wwwroot) and its data API
//   :5000  the command WebSocket the remote page talks to
// Both listen on this computer only unless "Wi-Fi remote" is turned on.
// Phones away from home don't use these: they go through the cloud relay.

const fs = require('fs');
const http = require('http');
const path = require('path');
const { EventEmitter } = require('events');
const { WebSocketServer } = require('ws');

const REPO = path.resolve(__dirname, '..', '..');
const WWWROOT = path.join(REPO, 'GameWallControlServer', 'wwwroot');
const gamewall = require(path.join(REPO, 'web', 'api', '_lib', 'gamewall.js'));

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
};

// ---------------------------------------------------------------- schedule cache

/** One ESPN fetch shared by the remote page and the Day Planner (30 s cache). */
class ScheduleSource {
  constructor(build = gamewall.buildSchedule, maxAgeMs = 30_000) {
    this.build = build;
    this.maxAgeMs = maxAgeMs;
    this.data = { games: [], sourceOk: false, error: 'Not loaded yet' };
    this.fetchedAt = 0;
    this.pending = null;
  }

  get games() { return this.data.games || []; }

  async get() {
    if (Date.now() - this.fetchedAt < this.maxAgeMs) return this.data;
    this.pending ??= this.build()
      .then(data => {
        // Keep the last good list if ESPN is briefly unreachable.
        if (data.sourceOk || !this.games.length) this.data = data;
        this.fetchedAt = Date.now();
      })
      .catch(() => { this.fetchedAt = Date.now(); })
      .finally(() => { this.pending = null; });
    await this.pending;
    return this.data;
  }
}

// ---------------------------------------------------------------- remote page + API

function sendJson(res, body, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function createRemoteServer(schedule) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://local');
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }

      if (url.pathname === '/api/schedule') return sendJson(res, await schedule.get());
      if (url.pathname === '/api/networks') return sendJson(res, gamewall.networksData);
      if (url.pathname === '/api/panel-data') {
        const gameId = url.searchParams.get('gameId');
        if (!gameId) return sendJson(res, { error: 'gameId is required' }, 400);
        return sendJson(res, await gamewall.buildPanelData(gameId, url.searchParams.get('sport') || 'football'));
      }

      const relative = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
      const file = path.join(WWWROOT, path.normalize(relative));
      // Never serve anything outside the remote's own folder.
      if (!file.startsWith(WWWROOT + path.sep)) { res.writeHead(403); res.end(); return; }
      fs.readFile(file, (err, body) => {
        if (err) { res.writeHead(404); res.end('Not found'); return; }
        res.writeHead(200, {
          'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
          'cache-control': 'no-cache',
          'x-content-type-options': 'nosniff',
        });
        res.end(req.method === 'HEAD' ? undefined : body);
      });
    } catch (_) {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
}

// ---------------------------------------------------------------- command socket

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function hostnameOf(value) {
  try { return new URL(value.includes('://') ? value : `http://${value}`).hostname; } catch (_) { return null; }
}

/**
 * A web page may only open the command socket if it was served by this computer:
 * its origin must be this machine (loopback) or the same host name the socket was
 * reached at. Without this, any website open in a browser on this computer could
 * drive the wall through ws://localhost:5000.
 */
function originAllowed(origin, hostHeader) {
  if (!origin) return true; // not a browser page
  const originHost = hostnameOf(origin);
  if (!originHost) return false;
  if (LOOPBACK.has(originHost)) return true;
  return originHost === hostnameOf(hostHeader || '');
}

/** Events: 'command' (cmd), 'clientJoined'. */
class CommandServer extends EventEmitter {
  constructor() {
    super();
    this.clients = new Map(); // socket -> name
    this.wss = null;
  }

  start(port, host) {
    return new Promise((resolve, reject) => {
      this.wss = new WebSocketServer({
        port, host, maxPayload: 1024 * 1024,
        verifyClient: info => originAllowed(info.origin, info.req.headers.host),
      });
      this.wss.once('listening', resolve);
      this.wss.once('error', reject);
      this.wss.on('connection', socket => this.onConnection(socket));
    });
  }

  stop() {
    for (const socket of this.clients.keys()) { try { socket.terminate(); } catch (_) {} }
    this.wss?.close();
  }

  get port() { return this.wss?.address()?.port; }

  getClientNames() { return [...this.clients.values()]; }

  onConnection(socket) {
    this.clients.set(socket, 'Unnamed remote');
    socket.isAlive = true;
    socket.on('pong', () => { socket.isAlive = true; });
    socket.on('error', () => {});
    socket.on('close', () => {
      this.clients.delete(socket);
      this.broadcastClients();
      this.emit('clientJoined');
    });
    socket.on('message', data => {
      let command;
      try { command = JSON.parse(data.toString()); } catch (_) { return; }
      if (!command || typeof command !== 'object' || typeof command.action !== 'string') return;
      if (command.action === 'hello') {
        this.clients.set(socket, String(command.name || '').trim().slice(0, 40) || 'Unnamed remote');
        this.broadcastClients();
        this.emit('clientJoined');
        return;
      }
      command.from = this.clients.get(socket);
      delete command.viaCloud; // only the cloud link may mark a command as coming from the relay
      this.emit('command', command);
    });
    this.broadcastClients();
    this.emit('clientJoined');

    // Drop remotes that vanished without closing (phone locked, Wi-Fi dropped).
    this.pingTimer ??= setInterval(() => {
      for (const client of this.clients.keys()) {
        if (!client.isAlive) { client.terminate(); continue; }
        client.isAlive = false;
        try { client.ping(); } catch (_) {}
      }
    }, 30_000).unref();
  }

  broadcastClients() { this.broadcast({ type: 'clients', names: this.getClientNames() }); }

  broadcast(message) {
    const text = JSON.stringify(message);
    for (const socket of this.clients.keys()) {
      if (socket.readyState !== 1) continue;
      // A stuck remote must not hold memory for everyone else's updates.
      if (socket.bufferedAmount > 4 * 1024 * 1024) { socket.terminate(); continue; }
      try { socket.send(text); } catch (_) {}
    }
  }
}

module.exports = { ScheduleSource, createRemoteServer, CommandServer, originAllowed, WWWROOT, gamewall };
