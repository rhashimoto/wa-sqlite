import * as Comlink from 'comlink';

const BUSY_BOUND_MS = 1000;
const OPEN_BOUND_MS = 5000;

/**
 * A held write lock must not keep another connection waiting past
 * busy_timeout, and an exclusive holder must make a second open fail
 * while it stays open.
 * @param {{ build: string, config: string }} params
 */
export function vfs_lock_wait({ build, config }) {
  describe('vfs_lock_wait', function() {
    const terminators = [];
    afterEach(function() {
      for (const terminate of terminators.splice(0)) terminate();
    });

    // Each connection is in a worker of its own.
    async function open(filename) {
      const { sqlite3, terminate } = await connect(build, config);
      terminators.push(terminate);
      return { sqlite3, db: await sqlite3.open_v2(filename) };
    }

    async function rows(sqlite3, db, sql) {
      const values = [];
      await sqlite3.exec(db, sql, Comlink.proxy(row => { values.push(row); }));
      return values;
    }

    it('should honor busy_timeout while another connection holds a write lock', async function() {
      const filename = `busy-timeout-${Math.random().toString(36).slice(2)}`;
      const holder = await open(filename);
      await rows(holder.sqlite3, holder.db, 'CREATE TABLE t(x INTEGER); INSERT INTO t VALUES (1);');
      const writer = await open(filename);
      await rows(writer.sqlite3, writer.db, 'PRAGMA busy_timeout=300');

      // The holder stays in the transaction while the writer waits.
      await rows(holder.sqlite3, holder.db, 'BEGIN IMMEDIATE; UPDATE t SET x = 2;');

      const started = Date.now();
      let message = null;
      try {
        await rows(writer.sqlite3, writer.db, 'UPDATE t SET x = 3');
      } catch (e) {
        message = e.message;
      }
      const elapsed = Date.now() - started;
      await rows(holder.sqlite3, holder.db, 'ROLLBACK');

      // The timed-out write must not have committed.
      const deadline = Date.now() + 8000;
      let value;
      while (true) {
        try {
          value = await rows(writer.sqlite3, writer.db, 'SELECT x FROM t');
          break;
        } catch (e) {
          if (e.message !== 'database is locked' || Date.now() >= deadline) throw e;
        }
      }
      expect({
        message,
        withinBound: elapsed < BUSY_BOUND_MS,
        value,
      }).toEqual({
        message: 'database is locked',
        withinBound: true,
        value: [[1]],
      });
    });

    it('should not leave a second open waiting for an exclusive holder to close', async function() {
      const filename = `exclusive-${Math.random().toString(36).slice(2)}`;
      const holder = await open(filename);
      await rows(holder.sqlite3, holder.db, 'PRAGMA locking_mode=EXCLUSIVE; CREATE TABLE t(x); INSERT INTO t VALUES (1);');
      const other = await connect(build, config);
      terminators.push(other.terminate);

      // The holder stays open. The second open must fail without waiting
      // for that holder to close.
      const started = Date.now();
      let opened = false;
      let message = null;
      try {
        await other.sqlite3.open_v2(filename);
        opened = true;
      } catch (e) {
        message = e.message;
      }
      const elapsed = Date.now() - started;
      expect({
        opened,
        message,
        withinBound: elapsed < OPEN_BOUND_MS,
        holder: await rows(holder.sqlite3, holder.db, 'SELECT x FROM t'),
      }).toEqual({
        opened: false,
        message: 'database is locked',
        withinBound: true,
        holder: [[1]],
      });
    });
  });
}

/**
 * Starts a test worker and returns its SQLite API with a way to terminate
 * the worker directly, whatever TestContext.destroy() does first.
 * @param {string} build
 * @param {string} config
 */
async function connect(build, config) {
  const url = new URL('./test-worker.js', import.meta.url);
  url.searchParams.set('build', build);
  url.searchParams.set('config', config);
  url.searchParams.set('reset', 'false');
  const worker = new Worker(url, { type: 'module' });
  const port = await new Promise((resolve, reject) => {
    worker.addEventListener('message', ({ data, ports }) => {
      if (ports[0]) {
        resolve(ports[0]);
      } else {
        worker.terminate();
        reject(Object.assign(new Error(data?.message), data));
      }
    }, { once: true });
  });
  return { sqlite3: Comlink.wrap(port).sqlite3, terminate: () => worker.terminate() };
}
