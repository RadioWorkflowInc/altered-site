// Data layer. Two collections: stations (keyed by id) and shows (keyed by number),
// plus `meta` for one-time markers.
import fs from 'node:fs';
import { config } from './config.js';

class MemoryStore {
  constructor(file) {
    this.file = file;
    this.d = { stations: {}, shows: {} };
    if (file && fs.existsSync(file)) this.d = JSON.parse(fs.readFileSync(file, 'utf8'));
    this.d.meta = this.d.meta || {};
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
  // A wrong password for this account. After `max` in a row the login is locked for lockMs.
  async loginFailed(id, max, lockMs) {
    const s = this.d.stations[id];
    if (!s) return;
    Object.assign(s, failPatch(s, max, lockMs)); this._save();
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
}

const failPatch = (s, max, lockMs) => {
  const n = (s.login_fails || 0) + 1;
  return n >= max ? { login_fails: 0, login_locked_until: new Date(Date.now() + lockMs).toISOString() } : { login_fails: n };
};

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
  // In a transaction so wrong passwords sent at the same time are all counted.
  async loginFailed(id, max, lockMs) {
    const ref = this.db.collection('stations').doc(id);
    await this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists) tx.update(ref, failPatch(snap.data(), max, lockMs));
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
}

export async function makeStore() {
  if (config.dataBackend === 'memory') return new MemoryStore(config.dataFile);
  const { Firestore } = await import('@google-cloud/firestore');
  const options = { ignoreUndefinedProperties: true };
  if (config.firestoreDatabaseId) options.databaseId = config.firestoreDatabaseId;
  return new FirestoreStore(new Firestore(options));
}
