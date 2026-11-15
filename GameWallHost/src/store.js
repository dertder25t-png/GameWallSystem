'use strict';
// Where the wall keeps its settings and its cloud identity: agent.json in the app's
// data folder. The device secret and signing key are encrypted with the operating
// system's keyring when one is available (Electron safeStorage: KWallet / GNOME
// keyring on Linux, DPAPI on Windows). Without a keyring they are stored as-is in a
// file only this user can read.

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULTS = {
  deviceId: null,
  deviceSecretProtected: null,
  signKeyProtected: null,
  commandTopic: null,
  stateTopic: null,
  deviceName: os.hostname(),
  // When false (default) the local remote only accepts this computer.
  lanRemote: false,
  firstRunDone: false,
  monitor: null,
};

class AgentStore {
  /** @param safeStorage Electron's safeStorage, or null (tests, no keyring). */
  constructor(folder, safeStorage = null) {
    this.folder = folder;
    this.filePath = path.join(folder, 'agent.json');
    this.safeStorage = safeStorage;
    this.settings = { ...DEFAULTS };
    try {
      Object.assign(this.settings, JSON.parse(fs.readFileSync(this.filePath, 'utf8')));
    } catch (_) {
      // Missing or damaged file just means we register again.
    }
  }

  get hasIdentity() {
    const s = this.settings;
    return Boolean(s.deviceId && s.commandTopic && s.stateTopic
      && this.unprotect(s.deviceSecretProtected) && this.unprotect(s.signKeyProtected));
  }

  save() {
    fs.mkdirSync(this.folder, { recursive: true });
    const tmp = this.filePath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.settings, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }

  canEncrypt() {
    try { return Boolean(this.safeStorage && this.safeStorage.isEncryptionAvailable()); }
    catch (_) { return false; }
  }

  protect(plain) {
    if (this.canEncrypt()) return 'enc:' + this.safeStorage.encryptString(plain).toString('base64');
    return 'raw:' + Buffer.from(plain, 'utf8').toString('base64');
  }

  unprotect(stored) {
    if (typeof stored !== 'string' || !stored) return null;
    try {
      if (stored.startsWith('enc:')) {
        if (!this.canEncrypt()) return null;
        return this.safeStorage.decryptString(Buffer.from(stored.slice(4), 'base64'));
      }
      if (stored.startsWith('raw:')) return Buffer.from(stored.slice(4), 'base64').toString('utf8');
    } catch (_) {
      // Keyring changed or the file was copied from another machine: register again.
    }
    return null;
  }

  resetIdentity() {
    Object.assign(this.settings, {
      deviceId: null, deviceSecretProtected: null, signKeyProtected: null, commandTopic: null, stateTopic: null,
    });
    this.save();
  }
}

module.exports = { AgentStore };
