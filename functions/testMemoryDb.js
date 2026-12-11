'use strict';

function createMemoryDb() {
  const store = new Map();
  const writes = [];
  let seq = 0;

  function documentApi(path) {
    return {
      id: path.split('/').pop(),
      path,
      collection(name) {
        return collectionApi(`${path}/${name}`);
      },
      async get() {
        const v = store.get(path);
        return {
          exists: v != null,
          id: this.id,
          data: () => (v ? { ...v } : undefined)
        };
      },
      async set(data, opts) {
        writes.push(`set ${path}`);
        const prev = store.get(path) || {};
        store.set(path, opts && opts.merge ? { ...prev, ...(data || {}) } : { ...(data || {}) });
      },
      async update(data) {
        if (!store.has(path)) {
          const err = new Error(`not found ${path}`);
          err.code = 5;
          throw err;
        }
        writes.push(`update ${path}`);
        store.set(path, { ...(store.get(path) || {}), ...(data || {}) });
      }
    };
  }

  function queryApi(colPath, filters, limitN) {
    return {
      where(field, op, value) {
        return queryApi(colPath, filters.concat([{ field, op, value }]), limitN);
      },
      orderBy() {
        return this;
      },
      limit(n) {
        return queryApi(colPath, filters, n);
      },
      async get() {
        const prefix = `${colPath}/`;
        const docs = [];
        for (const [path, data] of store) {
          if (!path.startsWith(prefix)) continue;
          const rest = path.slice(prefix.length);
          if (rest.includes('/')) continue;
          const row = data || {};
          const ok = filters.every((f) => (f.op === '==' ? row[f.field] === f.value : false));
          if (!ok) continue;
          docs.push({
            id: rest,
            exists: true,
            data: () => ({ ...row }),
            ref: documentApi(path)
          });
          if (limitN && docs.length >= limitN) break;
        }
        return { docs, empty: docs.length === 0, size: docs.length };
      }
    };
  }

  function collectionApi(colPath) {
    return {
      doc(id) {
        const docId = id == null || id === '' ? `auto${++seq}` : String(id);
        return documentApi(`${colPath}/${docId}`);
      },
      where(field, op, value) {
        return queryApi(colPath, [{ field, op, value }]);
      },
      orderBy() {
        return queryApi(colPath, []);
      },
      limit(n) {
        return queryApi(colPath, [], n);
      },
      async add(data) {
        const ref = this.doc();
        await ref.set(data);
        return ref;
      },
      get() {
        return queryApi(colPath, []).get();
      }
    };
  }

  const db = {
    _store: store,
    collection(name) {
      return collectionApi(name);
    },
    batch() {
      const ops = [];
      return {
        set(ref, data, opts) {
          ops.push(() => ref.set(data, opts));
          return this;
        },
        update(ref, data) {
          ops.push(() => ref.update(data));
          return this;
        },
        async commit() {
          for (const op of ops) await op();
        }
      };
    },
    async runTransaction(fn) {
      return fn({
        get: (ref) => ref.get(),
        set: (ref, data, opts) => ref.set(data, opts),
        update: (ref, data) => ref.update(data)
      });
    }
  };

  return { db, writes, store };
}

module.exports = { createMemoryDb };
