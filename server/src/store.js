// Data layer. Two collections: stations (keyed by id) and shows (keyed by number),
// plus `meta` for one-time markers.
import fs from 'node:fs';
import { config } from './config.js';

class MemoryStore {
  constructor(file) {
    this.file = file;
    this.d = { stations: {}, shows: {}, machineKeys: {} };
    if (file && fs.existsSync(file)) this.d = JSON.parse(fs.readFileSync(file, 'utf8'));
    this.d.meta = this.d.meta || {};
    this.d.machineKeys = this.d.machineKeys || {};
  }
  _save() { if (this.file) fs.writeFileSync(this.file, JSON.stringify(this.d)); }
  async getStation(id) { return this.d.stations[id] ? { ...this.d.stations[id] } : null; }
  async createStation(id, data) {
    if (this.d.stations[id]) return false;
    this.d.stations[id] = { ...data, id }; this._save(); return true;
  }
  async updateStation(id, patch) { Object.assign(this.d.stations[id], patch); this._save(); }
  async listStations() { return Object.values(this.d.stations).map((s) => ({ ...s })); }
  async deleteStation(id) { delete this.d.stations[id]; this._save(); }
  // One login try, decided and recorded in one step (see attemptPatch).
  async loginAttempt(id, attempt) {
    const s = this.d.stations[id];
    if (!s) return { result: 'wrong' };
    const r = attemptPatch(s, attempt);
    if (r.patch) { Object.assign(s, r.patch); this._save(); }
    return r;
  }
  // Counts one delivery confirmation email before it is sent. False once `max` were
  // counted in the current window. Check and count in one step so parallel requests cannot pass.
  async countDeliverySend(id, max, windowMs) {
    const s = this.d.stations[id], patch = s && sendPatch(s, max, windowMs);
    if (!patch) return false;
    Object.assign(s, patch); this._save(); return true;
  }
  async getShow(n) { return this.d.shows[n] ? structuredClone(this.d.shows[n]) : null; }
  async putShow(n, data) { this.d.shows[n] = structuredClone({ ...data, number: n }); this._save(); }
  // Create-only: false if the show already exists.
  async createShow(n, data) {
    if (this.d.shows[n]) return false;
    await this.putShow(n, data); return true;
  }
  async listShows() { return Object.values(this.d.shows).map((s) => structuredClone(s)); }
  // One-time marker: true for the first caller only, until released.
  async claim(name) {
    if (Object.hasOwn(this.d.meta, name)) return false;
    this.d.meta[name] = new Date().toISOString(); this._save(); return true;
  }
  async release(name) { delete this.d.meta[name]; this._save(); }
  // Dedicated machine API key records (one-way digests only; never exposed over HTTP admin routes).
  async getMachineKey(id) {
    return Object.hasOwn(this.d.machineKeys, id) ? structuredClone(this.d.machineKeys[id]) : null;
  }
  async putMachineKey(id, data) {
    this.d.machineKeys[id] = structuredClone({ ...data, id }); this._save();
  }
  async updateMachineKey(id, patch) {
    if (!Object.hasOwn(this.d.machineKeys, id)) return;
    Object.assign(this.d.machineKeys[id], structuredClone(patch)); this._save();
  }
  async deleteMachineKey(id) {
    delete this.d.machineKeys[id]; this._save();
  }
}

// After `max` wrong passwords in a row the login is locked. A lock that starts within
// maxLockMs of the end of the last one lasts twice as long, up to maxLockMs, so locking a
// login again and again gets slower each time. A wrong password sent with a trusted
// device token also counts against that device, which stops being trusted after
// deviceMaxFails in a row.
const failPatch = (s, { max, lockMs, maxLockMs, deviceMaxFails }, live, device, now) => {
  const n = (s.login_fails || 0) + 1, patch = {};
  if (n < max) patch.login_fails = n;
  else {
    const lastEnd = Date.parse(s.login_locked_until || 0) || 0;
    const locks = now - lastEnd < maxLockMs ? (s.login_locks || 0) + 1 : 1;
    const ms = Math.min(lockMs * 2 ** Math.min(locks - 1, 30), maxLockMs);
    Object.assign(patch, { login_fails: 0, login_locks: locks, login_locked_until: new Date(now + ms).toISOString() });
  }
  if (device) {
    patch.devices = live.flatMap((d) => {
      if (d !== device) return [d];
      const fails = (d.fails || 0) + 1;
      return fails >= deviceMaxFails ? [] : [{ ...d, fails }];
    });
  }
  return patch;
};

// One login try against the stored account `s`. `ok` says whether the password matched the
// hash read under password version `pwV`; `sent` are hashes of the device tokens the caller
// sent; `fresh` is a new device entry to use if none of them is trusted. Returns the result
// ('ok', 'wrong', 'locked', or 'changed' when the password changed meanwhile), the hash of
// the device to hand back, and the patch to save.
// - During a lock only a trusted device of this account gets past. Other tries change
//   nothing, right or wrong, so they cannot tell a right password from a wrong one.
// - A right password keeps the device trusted for another stretch (at most maxDevices,
//   newest last). It lifts nothing during a lock: that was set by someone else's wrong
//   passwords and stays for everyone else until it ends.
export function attemptPatch(s, { ok, pwV, sent, policy, fresh, maxDevices }) {
  const now = Date.now();
  if ((s.pw_v || 0) !== pwV) return { result: 'changed', patch: null };
  const live = (s.devices || []).filter((d) => Date.parse(d.exp) > now);
  const device = live.find((d) => sent.includes(d.h)) || null;
  const locked = Date.parse(s.login_locked_until || 0) > now;
  if (locked && !device) return { result: 'locked', patch: null };
  if (!ok) return { result: 'wrong', patch: failPatch(s, policy, live, device, now) };
  const entry = device ? { ...device, exp: fresh.exp, fails: 0 } : fresh;
  const devices = [...live.filter((d) => d !== device), entry].slice(-maxDevices);
  return { result: 'ok', device: entry.h, patch: locked ? { devices } : { devices, login_fails: 0, login_locks: 0, login_locked_until: null } };
}

const sendPatch = (s, max, windowMs) => {
  const now = Date.now(), fresh = !(now - Date.parse(s.delivery_sends_since || 0) < windowMs);
  const n = fresh ? 0 : (s.delivery_sends || 0);
  if (n >= max) return null;
  return { delivery_sends: n + 1, delivery_sends_since: fresh ? new Date(now).toISOString() : s.delivery_sends_since };
};

const alreadyExists = (e) => e.code === 6 || /ALREADY_EXISTS/.test(String(e.message));

class FirestoreStore {
  constructor(db) { this.db = db; }
  async getStation(id) {
    const snap = await this.db.collection('stations').doc(id).get();
    return snap.exists ? { ...snap.data(), id } : null;
  }
  async createStation(id, data) {
    try { await this.db.collection('stations').doc(id).create({ ...data, id }); return true; }
    catch (e) { if (alreadyExists(e)) return false; throw e; }
  }
  async updateStation(id, patch) { await this.db.collection('stations').doc(id).update(patch); }
  async listStations() { return (await this.db.collection('stations').get()).docs.map((d) => ({ ...d.data(), id: d.id })); }
  async deleteStation(id) { await this.db.collection('stations').doc(id).delete(); }
  // In a transaction so tries sent at the same time are all counted and see each other.
  async loginAttempt(id, attempt) {
    const ref = this.db.collection('stations').doc(id);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return { result: 'wrong' };
      const r = attemptPatch(snap.data(), attempt);
      if (r.patch) tx.update(ref, r.patch);
      return r;
    });
  }
  async countDeliverySend(id, max, windowMs) {
    const ref = this.db.collection('stations').doc(id);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref), patch = snap.exists && sendPatch(snap.data(), max, windowMs);
      if (!patch) return false;
      tx.update(ref, patch); return true;
    });
  }
  async getShow(n) {
    const snap = await this.db.collection('shows').doc(String(n)).get();
    return snap.exists ? snap.data() : null;
  }
  async putShow(n, data) { await this.db.collection('shows').doc(String(n)).set({ ...data, number: n }); }
  async createShow(n, data) {
    try { await this.db.collection('shows').doc(String(n)).create({ ...data, number: n }); return true; }
    catch (e) { if (alreadyExists(e)) return false; throw e; }
  }
  async listShows() { return (await this.db.collection('shows').get()).docs.map((d) => d.data()); }
  async claim(name) {
    try { await this.db.collection('meta').doc(name).create({ at: new Date().toISOString() }); return true; }
    catch (e) { if (alreadyExists(e)) return false; throw e; }
  }
  async release(name) { await this.db.collection('meta').doc(name).delete(); }
  // Read-only lookup for revocable internal integration keys (provisioned out-of-band).
  async getMachineKey(id) {
    const snap = await this.db.collection('machine_keys').doc(String(id)).get();
    return snap.exists ? { ...snap.data(), id: snap.id } : null;
  }
}

export async function makeStore() {
  if (config.dataBackend === 'memory') return new MemoryStore(config.dataFile);
  const { Firestore } = await import('@google-cloud/firestore');
  const options = { ignoreUndefinedProperties: true };
  if (config.firestoreDatabaseId) options.databaseId = config.firestoreDatabaseId;
  return new FirestoreStore(new Firestore(options));
}
