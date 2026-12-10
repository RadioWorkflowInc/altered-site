// File layer for the MP3s. Private: nothing here is ever served without a login check.
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

class LocalFiles {
  constructor(dir) { this.dir = path.resolve(dir); }
  _p(key) {
    const full = path.resolve(this.dir, key);
    if (!full.startsWith(this.dir + path.sep)) throw new Error('bad path');
    return full;
  }
  async save(key, buffer) { const p = this._p(key); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, buffer); }
  async size(key) { try { return fs.statSync(this._p(key)).size; } catch { return null; } }
  read(key) { return fs.createReadStream(this._p(key)); }
}

class GcsFiles {
  constructor(bucket) { this.bucket = bucket; }
  async save(key, buffer, contentType) {
    await this.bucket.file(key).save(buffer, { resumable: false, contentType, metadata: { cacheControl: 'private, no-store' } });
  }
  async size(key) {
    try { const [m] = await this.bucket.file(key).getMetadata(); return Number(m.size); }
    catch (e) { if (e.code === 404) return null; throw e; }
  }
  read(key) { return this.bucket.file(key).createReadStream(); }
}

export async function makeFiles() {
  if (config.filesBackend === 'local') return new LocalFiles(config.localFilesDir);
  const { Storage } = await import('@google-cloud/storage');
  return new GcsFiles(new Storage().bucket(config.gcsBucket));
}
