import { TestContext } from "./TestContext.js";
import { vfs_xOpen } from "./vfs_xOpen.js";
import { vfs_xAccess } from "./vfs_xAccess.js";
import { vfs_xClose } from "./vfs_xClose.js";
import { vfs_xRead } from "./vfs_xRead.js";
import { vfs_xWrite } from "./vfs_xWrite.js";
import { vfs_sparse_write } from "./vfs_sparse_write.js";
import { vfs_commit_survives } from "./vfs_commit_survives.js";
import { vfs_idb_factory } from "./vfs_idb_factory.js";
import { supportsStorageBuckets } from "./customFactory.js";

import SQLiteESMFactory from '../dist/wa-sqlite-async.mjs';
import * as SQLite from '../src/sqlite-api.js';
import * as VFS from '../src/VFS.js';
import { IDBBatchAtomicVFS } from "../src/examples/IDBBatchAtomicVFS.js";

const CONFIG = 'IDBBatchAtomicVFS';
const BUILDS = ['asyncify', 'jspi'];

const supportsJSPI = await TestContext.supportsJSPI();

describe(CONFIG, function() {
  for (const build of BUILDS) {
    if (build === 'jspi' && !supportsJSPI) return;

    describe(build, function() {
      const context = new TestContext({ build, config: CONFIG });
    
      vfs_xAccess(context);
      vfs_xOpen(context);
      vfs_xClose(context);
      vfs_xRead(context);
      vfs_xWrite(context);
      vfs_sparse_write(context);
      vfs_commit_survives({ build });
    });
  }

  it('should upgrade v5', async function() {
    await idbX(indexedDB.deleteDatabase('test'));

    {
      // Load IndexedDB with v5 data.
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('test', 5);
        request.onupgradeneeded = () => {
          const db = request.result;
          db.createObjectStore('blocks', {
            keyPath: ['path', 'offset', 'version']
          }).createIndex('version', ['path', 'version']);
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });

      const data = await fetch(new URL('./data/idbv5.json', import.meta.url))
        .then(response => response.json());
      const blocks = db.transaction('blocks', 'readwrite').objectStore('blocks');
      await Promise.all(data.blocks.map(block => {
        block.data = new Uint8Array(block.data);
        return idbX(blocks.put(block));
      }));
      db.close();
    }

    // Initialize SQLite.
    const module = await SQLiteESMFactory();
    const sqlite3 = SQLite.Factory(module);

    const vfs = await IDBBatchAtomicVFS.create('test', module);
    // @ts-ignore
    sqlite3.vfs_register(vfs, true);

    const db = await sqlite3.open_v2('demo');

    let integrity = '';
    await sqlite3.exec(db, 'PRAGMA integrity_check', (row, columns) => {
      integrity = /** @type {string} */(row[0]);
    });
    expect(integrity).toBe('ok');

    const rows = [];
    await sqlite3.exec(db, 'SELECT x FROM foo ORDER BY rowid LIMIT 3', (row, columns) => {
      rows.push(row[0]);
    });
    expect(rows).toEqual([1, 2, 3]);

    await sqlite3.close(db);
    await vfs.close();

    await idbX(indexedDB.deleteDatabase('test'));
  });

  it('should release the lock when IndexedDB fails', async function() {
    const name = 'test-lock-failure';
    await idbX(indexedDB.deleteDatabase(name));

    const vfs = await IDBBatchAtomicVFS.create(name, {});
    const flags = VFS.SQLITE_OPEN_CREATE | VFS.SQLITE_OPEN_READWRITE | VFS.SQLITE_OPEN_MAIN_DB;
    const pOut = new DataView(new ArrayBuffer(4));
    const held = async () => (await navigator.locks.query()).held
      .filter(lock => lock.name.includes(name)).length;
    const failing = async f => {
      const get = IDBObjectStore.prototype.get;
      IDBObjectStore.prototype.get = () => { throw new DOMException('test', 'UnknownError'); };
      try {
        return await f();
      } finally {
        IDBObjectStore.prototype.get = get;
      }
    };
    expect(await vfs.jOpen('/db', 1, flags, pOut)).toBe(VFS.SQLITE_OK);

    expect(await failing(() => vfs.jLock(1, VFS.SQLITE_LOCK_SHARED)))
      .toBe(VFS.SQLITE_IOERR_LOCK);
    expect(await held()).toBe(0);

    expect(await vfs.jLock(1, VFS.SQLITE_LOCK_SHARED)).toBe(VFS.SQLITE_OK);
    expect(await failing(() => vfs.jAccess('/other', 0, pOut)))
      .toBe(VFS.SQLITE_IOERR_ACCESS);
    expect(await vfs.jUnlock(1, VFS.SQLITE_LOCK_NONE)).toBe(VFS.SQLITE_IOERR_UNLOCK);
    expect(await held()).toBe(0);

    expect(await vfs.jLock(1, VFS.SQLITE_LOCK_SHARED)).toBe(VFS.SQLITE_OK);
    expect(await vfs.jUnlock(1, VFS.SQLITE_LOCK_NONE)).toBe(VFS.SQLITE_OK);

    await vfs.close();
    await idbX(indexedDB.deleteDatabase(name));
  });

  it('should clear write state when the lock is released', async function() {
    const name = 'test-failed-write';
    await idbX(indexedDB.deleteDatabase(name));

    const module = await SQLiteESMFactory();
    const sqlite3 = SQLite.Factory(module);
    const vfs = await IDBBatchAtomicVFS.create(name, module);
    // @ts-ignore
    sqlite3.vfs_register(vfs, false);
    const db = await sqlite3.open_v2('demo', undefined, name);

    await sqlite3.exec(db, `
      CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT);
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300)
        INSERT INTO t SELECT i, printf('%0600d', i) FROM n;
      PRAGMA cache_size=4;
      BEGIN;
    `);

    const { put, get } = IDBObjectStore.prototype;
    let puts = 0;
    IDBObjectStore.prototype.put = function(...args) {
      if (++puts > 25) throw new DOMException('test', 'UnknownError');
      return put.apply(this, args);
    };
    IDBObjectStore.prototype.get = function(...args) {
      if (puts > 25) throw new DOMException('test', 'UnknownError');
      return get.apply(this, args);
    };
    let failed = false;
    try {
      await sqlite3.exec(db, `UPDATE t SET v = v || 'y'`);
    } catch {
      failed = true;
    } finally {
      IDBObjectStore.prototype.put = put;
      IDBObjectStore.prototype.get = get;
    }
    expect(failed).toBeTrue();

    for (const file of vfs.mapIdToFile.values()) {
      expect(file.rollback).toBeFalsy();
      expect(file.changedPages.size).toBe(0);
    }

    const rows = [];
    await sqlite3.exec(db, `
      PRAGMA integrity_check;
      SELECT count(*), sum(length(v)) FROM t;
    `, row => rows.push(row[0]));
    expect(rows).toEqual(['ok', 300]);

    await sqlite3.close(db);
    await vfs.close();
    await idbX(indexedDB.deleteDatabase(name));
  });
});

describe(`${CONFIG} with a custom factory`, function() {
  if (supportsStorageBuckets()) {
    // One build only: where the database goes does not depend on the build.
    const context = new TestContext({ build: 'asyncify', config: `${CONFIG}-customFactory` });

    vfs_xAccess(context);
    vfs_xOpen(context);
    vfs_xClose(context);
    vfs_xRead(context);
    vfs_xWrite(context);
  }
  vfs_idb_factory({ config: CONFIG });
});

/**
 * @param {IDBRequest} request 
 * @returns {Promise}
 */
function idbX(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}