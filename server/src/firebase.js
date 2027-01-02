const admin = require('firebase-admin');
const crypto = require('crypto');

// ============ IN-MEMORY FIRESTORE FALLBACK ============
function createInMemoryFirestore() {
  const collections = new Map();

  function getCollectionMap(name) {
    if (!collections.has(name)) {
      collections.set(name, new Map());
    }
    return collections.get(name);
  }

  function makeDocSnapshot(id, data) {
    return {
      id,
      exists: data !== undefined,
      data: () => (data !== undefined ? { ...data } : undefined),
    };
  }

  function matchesFilter(docData, { field, op, value }) {
    const fieldVal = docData[field];
    switch (op) {
      case '==':
        return fieldVal === value;
      case '<':
        return fieldVal < value;
      case '<=':
        return fieldVal <= value;
      case '>':
        return fieldVal > value;
      case '>=':
        return fieldVal >= value;
      default:
        return false;
    }
  }

  function createQuery(colMap, filters = [], orderBys = [], limitCount = null) {
    return {
      where(field, op, value) {
        return createQuery(colMap, [...filters, { field, op, value }], orderBys, limitCount);
      },
      orderBy(field, direction = 'asc') {
        return createQuery(colMap, filters, [...orderBys, { field, direction }], limitCount);
      },
      limit(count) {
        return createQuery(colMap, filters, orderBys, count);
      },
      async get() {
        let entries = Array.from(colMap.entries()).filter(([, data]) =>
          filters.every((f) => matchesFilter(data, f))
        );

        for (const { field, direction } of orderBys) {
          entries.sort(([, a], [, b]) => {
            if (a[field] === b[field]) return 0;
            const cmp = a[field] < b[field] ? -1 : 1;
            return direction === 'desc' ? -cmp : cmp;
          });
        }

        if (limitCount !== null) {
          entries = entries.slice(0, limitCount);
        }

        const docs = entries.map(([id, data]) => ({
          id,
          exists: true,
          ref: { id, __colMap: colMap },
          data: () => ({ ...data }),
        }));

        return {
          empty: docs.length === 0,
          size: docs.length,
          docs,
          forEach: (cb) => docs.forEach(cb),
        };
      },
    };
  }

  function createDocRef(colMap, id) {
    return {
      id,
      __colMap: colMap,
      async get() {
        return makeDocSnapshot(id, colMap.get(id));
      },
      async set(data, options) {
        if (options && options.merge && colMap.has(id)) {
          colMap.set(id, { ...colMap.get(id), ...data });
        } else {
          colMap.set(id, { ...data });
        }
      },
      async update(data) {
        if (!colMap.has(id)) {
          throw new Error(`Document ${id} not found`);
        }
        colMap.set(id, { ...colMap.get(id), ...data });
      },
      async delete() {
        colMap.delete(id);
      },
    };
  }

  return {
    collection(name) {
      const colMap = getCollectionMap(name);
      const baseQuery = createQuery(colMap);
      return {
        ...baseQuery,
        doc(id) {
          return createDocRef(colMap, id);
        },
        async add(data) {
          const id = crypto.randomBytes(10).toString('hex');
          colMap.set(id, { ...data });
          return createDocRef(colMap, id);
        },
      };
    },
    batch() {
      const ops = [];
      return {
        update(ref, data) {
          ops.push({ type: 'update', ref, data });
        },
        delete(ref) {
          ops.push({ type: 'delete', ref });
        },
        async commit() {
          for (const op of ops) {
            const colMap = op.ref.__colMap;
            if (!colMap) continue;
            if (op.type === 'update' && colMap.has(op.ref.id)) {
              colMap.set(op.ref.id, { ...colMap.get(op.ref.id), ...op.data });
            } else if (op.type === 'delete') {
              colMap.delete(op.ref.id);
            }
          }
        },
      };
    },
  };
}

// ============ LOAD SERVICE ACCOUNT ============
let serviceAccount = null;
try {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;

  if (projectId && privateKey && clientEmail) {
    serviceAccount = {
      projectId,
      privateKey: privateKey.replace(/\\n/g, '\n'),
      clientEmail,
    };
    console.log('✅ Firebase loaded from environment variables');
  } else {
    serviceAccount = require('../serviceAccountKey.json');
    console.log('✅ Firebase loaded from file');
  }
} catch {
  console.warn('⚠️ Firebase credentials not found — running with in-memory fallback store');
  console.warn('   To connect Firestore, set FIREBASE_PROJECT_ID, FIREBASE_PRIVATE_KEY, and FIREBASE_CLIENT_EMAIL');
}

// ============ INITIALIZE FIREBASE ============
let db;
let bucket = null;
let firebaseConnected = false;
let storageBucketCandidates = [];

if (serviceAccount) {
  try {
    const projectId =
      process.env.FIREBASE_PROJECT_ID ||
      serviceAccount.projectId ||
      serviceAccount.project_id ||
      '';
    const rawBucket = (process.env.FIREBASE_STORAGE_BUCKET || '').trim();
    const normalizedBucket = rawBucket.replace(/^gs:\/\//i, '').replace(/\/+$/, '');

    const candidates = [];
    if (normalizedBucket) candidates.push(normalizedBucket);
    if (projectId) {
      candidates.push(`${projectId}.firebasestorage.app`);
      candidates.push(`${projectId}.appspot.com`);
    }
    storageBucketCandidates = [...new Set(candidates)];
    const defaultBucket = storageBucketCandidates[0] || undefined;

    if (!admin.apps.length) {
      const appConfig = {
        credential: admin.credential.cert(serviceAccount),
      };
      if (defaultBucket) {
        appConfig.storageBucket = defaultBucket;
      }
      admin.initializeApp(appConfig);
      console.log('🔥 Firebase Admin initialized successfully!');
    } else {
      console.log('🔥 Firebase Admin already initialized');
    }

    db = admin.firestore();
    bucket = defaultBucket ? admin.storage().bucket(defaultBucket) : null;
    firebaseConnected = true;
  } catch (error) {
    console.warn('⚠️ Failed to initialize Firebase Admin — falling back to in-memory store:', error.message);
    db = createInMemoryFirestore();
    bucket = null;
    storageBucketCandidates = [];
  }
} else {
  db = createInMemoryFirestore();
}

module.exports = { admin, db, bucket, storageBucketCandidates, firebaseConnected };