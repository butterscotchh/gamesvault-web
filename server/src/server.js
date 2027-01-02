const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const rateLimit = require('express-rate-limit');
const { body, validationResult } = require('express-validator');
require('dotenv').config();
const { admin, db, bucket, storageBucketCandidates, firebaseConnected } = require('./firebase');
const logger = require('./logger');

const app = express();
const PORT = process.env.PORT || 3000;
const HOST = '0.0.0.0';

app.set('trust proxy', 1);

// ============ ENV VALIDATION ============
const PROMO_CODE = process.env.PROMO_CODE || '';
const JWT_SECRET =
  process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 10
    ? process.env.JWT_SECRET
    : crypto.randomBytes(32).toString('hex');

if (!PROMO_CODE) {
  logger.warn('⚠️ PROMO_CODE not set — promo code validation will reject all codes until configured');
}
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 10) {
  logger.warn('⚠️ JWT_SECRET not set (or <10 chars) — using ephemeral in-memory secret for this session');
}

// ============ IMAGE UPLOAD CONFIG ============
const MAX_IMAGE_SIZE = 10 * 1024 * 1024; // 10MB

const EXTENSION_MIME_MAP = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jpe': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.pjpeg': 'image/jpeg',
  '.pjp': 'image/jpeg',
  '.png': 'image/png',
  '.apng': 'image/apng',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.dib': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.ico': 'image/x-icon',
  '.cur': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.svgz': 'image/svg+xml',
};

const UPLOADS_DIR = path.resolve(__dirname, '../uploads');
const inMemoryUploads = new Map();

function resolveSafeUploadPath(filename) {
  if (!/^[a-f0-9-]+\.[a-z0-9]+$/i.test(filename)) {
    return null;
  }
  const resolved = path.resolve(UPLOADS_DIR, filename);
  if (!resolved.startsWith(UPLOADS_DIR + path.sep)) {
    return null;
  }
  return resolved;
}

function getSafeImageExtension(file) {
  const rawExt = path.extname(file.originalname || '').toLowerCase();
  if (rawExt && Object.prototype.hasOwnProperty.call(EXTENSION_MIME_MAP, rawExt)) {
    return rawExt;
  }
  const mime = (file.mimetype || '').toLowerCase();
  const matchedEntry = Object.entries(EXTENSION_MIME_MAP).find(([, value]) => value === mime);
  return matchedEntry ? matchedEntry[0] : '.jpg';
}

function resolveImageMimeType(file, ext) {
  const mime = (file.mimetype || '').toLowerCase();
  if (mime.startsWith('image/')) {
    return mime;
  }
  return EXTENSION_MIME_MAP[ext] || 'image/jpeg';
}

function isSafeSvgBuffer(buffer) {
  const content = buffer.toString('utf8');
  return !/<\s*script\b|<\s*foreignObject\b|\bon[a-z]+\s*=|javascript:|data\s*:\s*text\/html/i.test(content);
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_IMAGE_SIZE,
    files: 1,
  },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const mime = (file.mimetype || '').toLowerCase();
    const isImageMime = mime.startsWith('image/');
    const isAllowedExt = Object.prototype.hasOwnProperty.call(EXTENSION_MIME_MAP, ext);

    if (isImageMime || (isAllowedExt && mime === 'application/octet-stream')) {
      return cb(null, true);
    }

    return cb(new Error('Format file harus berupa foto/gambar!'));
  },
});

const handleImageUpload = (req, res, next) => {
  upload.single('image')(req, res, (err) => {
    if (!err) return next();

    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: 'Ukuran foto maksimal 10MB!' });
      }
      return res.status(400).json({ error: 'Upload foto gagal!' });
    }

    return res.status(400).json({ error: err.message || 'Format foto tidak valid!' });
  });
};

const MAX_INLINE_FIRESTORE_BYTES = 650 * 1024; // ~867KB base64, safely under Firestore 1MB doc limit

const INLINE_SAFE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/avif',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);

function isStorageUnavailableError(error) {
  const code = error?.code;
  const msg = String(error?.message || '').toLowerCase();
  return (
    code === 404 ||
    code === 403 ||
    code === 412 ||
    msg.includes('bucket does not exist') ||
    msg.includes('not found') ||
    msg.includes('permission') ||
    msg.includes('billing') ||
    (msg.includes('storage') && msg.includes('disabled'))
  );
}

function saveProductImageInline(buffer, contentType) {
  const normalizedMime = contentType === 'image/jpg' ? 'image/jpeg' : contentType;
  if (!INLINE_SAFE_MIME_TYPES.has(normalizedMime)) {
    const err = new Error(
      'Firebase Storage belum aktif. Untuk menyimpan langsung di Firestore, gunakan format JPG, PNG, WEBP, GIF, BMP, atau AVIF.'
    );
    err.statusCode = 400;
    throw err;
  }

  if (buffer.length > MAX_INLINE_FIRESTORE_BYTES) {
    const err = new Error(
      'Firebase Storage belum aktif (paket Spark). Ukuran foto melebihi batas 650KB untuk disimpan di Firestore.'
    );
    err.statusCode = 400;
    throw err;
  }

  const base64 = buffer.toString('base64');
  return {
    image: `data:${normalizedMime};base64,${base64}`,
    imagePath: 'firestore-inline',
  };
}

async function saveProductImage(file) {
  const ext = getSafeImageExtension(file);
  const contentType = resolveImageMimeType(file, ext);

  if (contentType === 'image/svg+xml' && !isSafeSvgBuffer(file.buffer)) {
    const err = new Error('File SVG tidak aman!');
    err.statusCode = 400;
    throw err;
  }

  const filename = `${crypto.randomUUID()}${ext}`;

  if (firebaseConnected && admin?.apps?.length && Array.isArray(storageBucketCandidates) && storageBucketCandidates.length > 0) {
    const objectPath = `products/${filename}`;
    const downloadToken = crypto.randomUUID();
    let lastStorageError = null;

    for (const candidateName of storageBucketCandidates) {
      try {
        const candidateBucket = admin.storage().bucket(candidateName);
        const fileRef = candidateBucket.file(objectPath);

        await fileRef.save(file.buffer, {
          resumable: false,
          metadata: {
            contentType,
            cacheControl: 'public, max-age=31536000',
            metadata: {
              firebaseStorageDownloadTokens: downloadToken,
            },
          },
        });

        const image = `https://firebasestorage.googleapis.com/v0/b/${candidateBucket.name}/o/${encodeURIComponent(objectPath)}?alt=media&token=${downloadToken}`;
        return { image, imagePath: `storage:${candidateBucket.name}:${objectPath}` };
      } catch (error) {
        lastStorageError = error;
        logger.warn(
          `⚠️ Firebase Storage upload failed on bucket "${candidateName}" (code: ${error?.code || 'unknown'}): ${error?.message || error}`
        );
      }
    }

    if (lastStorageError && isStorageUnavailableError(lastStorageError)) {
      logger.warn('⚠️ Firebase Storage unavailable — storing compressed image directly in Firestore');
      return saveProductImageInline(file.buffer, contentType);
    }

    if (lastStorageError) {
      const storageErr = new Error(
        `Gagal upload ke Firebase Storage (${lastStorageError.code || 'ERROR'}): ${lastStorageError.message || 'unknown error'}`
      );
      storageErr.statusCode = 502;
      throw storageErr;
    }
  }

  // No Firebase Storage configured (e.g. local in-memory mode): persist inline data URL
  return saveProductImageInline(file.buffer, contentType);
}

async function deleteProductImage(imagePath) {
  if (!imagePath || typeof imagePath !== 'string' || imagePath === 'firestore-inline') return;

  if (imagePath.startsWith('memory:')) {
    const filename = imagePath.slice('memory:'.length);
    inMemoryUploads.delete(filename);
    return;
  }

  if (imagePath.startsWith('local:')) {
    const filename = imagePath.slice('local:'.length);
    const safePath = resolveSafeUploadPath(filename);
    if (!safePath) return;
    try {
      await fs.promises.unlink(safePath);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        logger.warn(`⚠️ Failed to delete local image (${filename}): ${error.message}`);
      }
    }
    return;
  }

  if (imagePath.startsWith('storage:') && firebaseConnected && admin?.apps?.length) {
    const firstColon = imagePath.indexOf(':');
    const secondColon = imagePath.indexOf(':', firstColon + 1);
    if (secondColon > firstColon) {
      const bucketName = imagePath.slice(firstColon + 1, secondColon);
      const objectPath = imagePath.slice(secondColon + 1);
      if (bucketName && objectPath.startsWith('products/')) {
        try {
          await admin.storage().bucket(bucketName).file(objectPath).delete({ ignoreNotFound: true });
        } catch (error) {
          logger.warn(`⚠️ Failed to delete old storage object (${objectPath}): ${error.message}`);
        }
      }
    }
    return;
  }

  if (firebaseConnected && bucket && imagePath.startsWith('products/')) {
    try {
      await bucket.file(imagePath).delete({ ignoreNotFound: true });
    } catch (error) {
      logger.warn(`⚠️ Failed to delete old storage object (${imagePath}): ${error.message}`);
    }
  }
}

function timingSafeMatch(input, expected) {
  if (!input || !expected) return false;
  const inputHash = crypto.createHash('sha256').update(input).digest();
  const expectedHash = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(inputHash, expectedHash);
}

function parseIsSold(rawValue, fallback = false) {
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    return { ok: true, value: fallback };
  }
  if (typeof rawValue === 'boolean') {
    return { ok: true, value: rawValue };
  }
  if (rawValue === 'true') {
    return { ok: true, value: true };
  }
  if (rawValue === 'false') {
    return { ok: true, value: false };
  }
  return { ok: false, value: fallback };
}

// ============ MIDDLEWARE ============
const allowedOrigins = [
  process.env.FRONTEND_URL || 'https://gamesvault.vercel.app',
  'http://localhost:3000',
  'http://localhost:5173',
].filter(Boolean);

const corsOptions = {
  origin: function (origin, callback) {
    if (!origin) return callback(null, true);

    if (allowedOrigins.indexOf(origin) !== -1 || process.env.NODE_ENV !== 'production') {
      callback(null, true);
    } else {
      console.warn(`⚠️ CORS blocked: ${origin}`);
      callback(new Error('Not allowed by CORS'));
    }
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
  credentials: true,
  optionsSuccessStatus: 200,
};

app.use(cors(corsOptions));
app.use(express.json({ limit: '1mb' }));

// ============ RATE LIMITING ============
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: { error: 'Terlalu banyak percobaan, coba lagi nanti!' },
  standardHeaders: true,
  legacyHeaders: false,
});

const promoLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: 'Terlalu banyak percobaan kode promo, coba lagi nanti!' },
  standardHeaders: true,
  legacyHeaders: false,
});

const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  message: { error: 'Terlalu banyak request, coba lagi nanti!' },
  standardHeaders: true,
  legacyHeaders: false,
});

// ============ JWT VERIFY MIDDLEWARE ============
const verifyToken = (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    logger.warn('❌ Token tidak ditemukan');
    return res.status(401).json({ error: 'Token diperlukan!' });
  }

  const token = authHeader.slice(7).trim();
  if (!token) {
    return res.status(401).json({ error: 'Token diperlukan!' });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (decoded.role !== 'admin' || typeof decoded.id !== 'string' || !decoded.id) {
      logger.warn('❌ Token bukan admin token');
      return res.status(403).json({ error: 'Akses ditolak!' });
    }
    req.user = decoded;
    next();
  } catch (error) {
    logger.warn(`❌ Token tidak valid: ${error.message}`);
    return res.status(401).json({ error: 'Token tidak valid!' });
  }
};

// ============ UPLOAD SERVING (LOCAL DISK / IN-MEMORY) ============
app.get('/api/uploads/:filename', (req, res) => {
  const filename = req.params.filename;
  const safePath = resolveSafeUploadPath(filename);
  if (!safePath) {
    return res.status(404).json({ error: 'File not found' });
  }

  const entry = inMemoryUploads.get(filename);
  if (entry) {
    res.setHeader('Content-Type', entry.contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    res.setHeader('Cache-Control', 'public, max-age=31536000');
    return res.send(entry.buffer);
  }

  if (fs.existsSync(safePath)) {
    const ext = path.extname(filename).toLowerCase();
    const contentType = EXTENSION_MIME_MAP[ext] || 'application/octet-stream';
    res.setHeader('Content-Type', contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    res.setHeader('Cache-Control', 'public, max-age=31536000');
    return res.sendFile(safePath);
  }

  return res.status(404).json({ error: 'File not found' });
});

// ============ AUTH ENDPOINTS ============
app.get('/api/auth/me', verifyToken, (req, res) => {
  res.json({
    valid: true,
    admin: {
      id: req.user.id,
      username: req.user.username,
    },
  });
});

app.post('/api/login', authLimiter, async (req, res) => {
  try {
    const { username, password } = req.body;

    if (!username || typeof username !== 'string' || username.trim().length === 0) {
      return res.status(400).json({ error: 'Username wajib diisi!' });
    }
    if (!password || typeof password !== 'string' || password.length < 6) {
      return res.status(400).json({ error: 'Password minimal 6 karakter!' });
    }

    const cleanUsername = username.trim();
    const snapshot = await db.collection('admins')
      .where('username', '==', cleanUsername)
      .get();

    if (snapshot.empty) {
      await db.collection('login_logs').add({
        username: cleanUsername,
        success: false,
        reason: 'not_found',
        userAgent: req.headers['user-agent'] || 'unknown',
        timestamp: new Date().toISOString(),
      });
      logger.warn(`❌ Login failed: ${cleanUsername} (not found)`);
      return res.status(401).json({
        success: false,
        error: 'Username atau password salah!',
      });
    }

    const adminDoc = snapshot.docs[0];
    const adminData = adminDoc.data();

    const isValid = await bcrypt.compare(password, adminData.passwordHash);

    if (!isValid) {
      await db.collection('login_logs').add({
        username: cleanUsername,
        success: false,
        reason: 'wrong_password',
        userAgent: req.headers['user-agent'] || 'unknown',
        timestamp: new Date().toISOString(),
      });
      logger.warn(`❌ Login failed: ${cleanUsername} (wrong password)`);
      return res.status(401).json({
        success: false,
        error: 'Username atau password salah!',
      });
    }

    const token = jwt.sign(
      { id: adminDoc.id, username: adminData.username, role: 'admin' },
      JWT_SECRET,
      { expiresIn: '24h' }
    );

    await db.collection('login_logs').add({
      username: adminData.username,
      success: true,
      reason: 'success',
      userAgent: req.headers['user-agent'] || 'unknown',
      timestamp: new Date().toISOString(),
    });

    logger.info(`✅ Login success: ${cleanUsername}`);
    res.json({
      success: true,
      message: 'Login berhasil!',
      token,
      admin: {
        id: adminDoc.id,
        username: adminData.username,
      },
    });
  } catch (error) {
    logger.error('Login error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/validate-promo', promoLimiter, async (req, res) => {
  try {
    const { code } = req.body;

    if (!code || typeof code !== 'string' || code.trim().length === 0) {
      return res.status(400).json({ error: 'Promo code wajib diisi!' });
    }

    if (PROMO_CODE && timingSafeMatch(code.trim(), PROMO_CODE)) {
      logger.info('✅ Promo code valid');
      return res.json({
        success: true,
        message: 'Promo code valid!',
      });
    }

    logger.warn('❌ Invalid promo code attempt');
    return res.status(401).json({
      success: false,
      error: 'Kode promo tidak valid!',
    });
  } catch (error) {
    logger.error('Promo validation error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ============ PRODUCTS ENDPOINTS ============
app.get('/api/products', apiLimiter, async (req, res) => {
  try {
    const snapshot = await db.collection('products').get();

    const products = [];
    snapshot.forEach((doc) => {
      products.push({ id: doc.id, ...doc.data() });
    });

    products.sort((a, b) => {
      const orderA = a.order !== undefined ? a.order : 999999;
      const orderB = b.order !== undefined ? b.order : 999999;
      return orderA - orderB;
    });

    logger.info(`📦 GET /api/products - ${products.length} products`);
    res.json(products);
  } catch (error) {
    logger.error('Error fetching products:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/products/:id', apiLimiter, async (req, res) => {
  try {
    const doc = await db.collection('products').doc(req.params.id).get();
    if (!doc.exists) {
      return res.status(404).json({ error: 'Product not found' });
    }
    logger.info(`📦 GET /api/products/${req.params.id}`);
    res.json({ id: doc.id, ...doc.data() });
  } catch (error) {
    logger.error('Error fetching product:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

const productValidators = [
  body('name')
    .trim()
    .isLength({ min: 1, max: 100 })
    .withMessage('Nama produk wajib diisi (1-100 karakter)!'),
  body('shopeeLink')
    .optional({ checkFalsy: true })
    .isURL({ protocols: ['http', 'https'], require_protocol: true })
    .withMessage('Link Shopee tidak valid!'),
  body('tokopediaLink')
    .optional({ checkFalsy: true })
    .isURL({ protocols: ['http', 'https'], require_protocol: true })
    .withMessage('Link Tokopedia tidak valid!'),
];

app.post('/api/products', verifyToken, handleImageUpload, productValidators, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      error: errors.array()[0].msg,
      errors: errors.array(),
    });
  }

  try {
    const { name, shopeeLink, tokopediaLink } = req.body;
    const cleanShopee = shopeeLink ? shopeeLink.trim() : '';
    const cleanTokopedia = tokopediaLink ? tokopediaLink.trim() : '';

    if (!cleanShopee && !cleanTokopedia) {
      return res.status(400).json({ error: 'Minimal satu link (Shopee/Tokopedia) harus diisi!' });
    }

    let image = '';
    let imagePath = '';
    if (req.file) {
      const saved = await saveProductImage(req.file);
      image = saved.image;
      imagePath = saved.imagePath;
    }

    const snapshot = await db.collection('products').get();
    let minOrder = 0;
    snapshot.forEach((doc) => {
      const order = doc.data().order;
      if (order !== undefined && order < minOrder) {
        minOrder = order;
      }
    });
    const newOrder = minOrder - 1;

    const productData = {
      name: name.trim(),
      image,
      imagePath,
      shopeeLink: cleanShopee,
      tokopediaLink: cleanTokopedia,
      isSold: false,
      order: newOrder,
      createdAt: new Date().toISOString(),
    };

    const docRef = await db.collection('products').add(productData);
    logger.info(`✅ Product added: ${productData.name} (order: ${newOrder})`);

    res.status(201).json({
      id: docRef.id,
      ...productData,
    });
  } catch (error) {
    logger.error(`Error adding product (${error?.code || 'unknown'}): ${error?.message || error}`);
    res.status(error.statusCode || 500).json({
      error: error.statusCode ? error.message : 'Gagal menambahkan produk!',
    });
  }
});

app.put('/api/products/order/bulk', verifyToken, async (req, res) => {
  try {
    const { orders } = req.body;

    if (!Array.isArray(orders) || orders.length === 0) {
      return res.status(400).json({ error: 'Orders array diperlukan!' });
    }

    const batch = db.batch();
    let validCount = 0;
    for (const item of orders) {
      if (
        item &&
        typeof item.id === 'string' &&
        item.id.trim().length > 0 &&
        typeof item.order === 'number' &&
        Number.isFinite(item.order)
      ) {
        const ref = db.collection('products').doc(item.id.trim());
        batch.update(ref, {
          order: item.order,
          updatedAt: new Date().toISOString(),
        });
        validCount += 1;
      }
    }

    if (validCount === 0) {
      return res.status(400).json({ error: 'Data urutan tidak valid!' });
    }

    await batch.commit();

    logger.info(`🔢 Bulk order updated: ${validCount} products`);
    res.json({
      success: true,
      message: `Updated ${validCount} products order`,
      updated: validCount,
    });
  } catch (error) {
    logger.error('Error bulk updating order:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.put('/api/products/:id', verifyToken, handleImageUpload, productValidators, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      error: errors.array()[0].msg,
      errors: errors.array(),
    });
  }

  try {
    const { name, shopeeLink, tokopediaLink, removeImage } = req.body;
    const cleanShopee = shopeeLink ? shopeeLink.trim() : '';
    const cleanTokopedia = tokopediaLink ? tokopediaLink.trim() : '';

    if (!cleanShopee && !cleanTokopedia) {
      return res.status(400).json({ error: 'Minimal satu link (Shopee/Tokopedia) harus diisi!' });
    }

    const docRef = db.collection('products').doc(req.params.id);
    const doc = await docRef.get();
    if (!doc.exists) {
      return res.status(404).json({ error: 'Product not found' });
    }

    const existingData = doc.data();
    const isSoldResult = parseIsSold(req.body.isSold, existingData.isSold || false);
    if (!isSoldResult.ok) {
      return res.status(400).json({ error: 'isSold harus boolean!' });
    }

    let nextImage = existingData.image || '';
    let nextImagePath = existingData.imagePath || '';
    let oldPathToDelete = null;

    if (req.file) {
      const saved = await saveProductImage(req.file);
      nextImage = saved.image;
      nextImagePath = saved.imagePath;
      if (existingData.imagePath) {
        oldPathToDelete = existingData.imagePath;
      }
    } else if (removeImage === 'true') {
      nextImage = '';
      nextImagePath = '';
      if (existingData.imagePath) {
        oldPathToDelete = existingData.imagePath;
      }
    }

    const updateData = {
      name: name.trim(),
      image: nextImage,
      imagePath: nextImagePath,
      shopeeLink: cleanShopee,
      tokopediaLink: cleanTokopedia,
      isSold: isSoldResult.value,
      updatedAt: new Date().toISOString(),
    };

    await docRef.update(updateData);

    if (oldPathToDelete) {
      await deleteProductImage(oldPathToDelete);
    }

    logger.info(`✏️ Product updated: ${updateData.name}`);

    res.json({
      id: req.params.id,
      ...existingData,
      ...updateData,
    });
  } catch (error) {
    logger.error(`Error updating product (${error?.code || 'unknown'}): ${error?.message || error}`);
    res.status(error.statusCode || 500).json({
      error: error.statusCode ? error.message : 'Gagal memperbarui produk!',
    });
  }
});

app.delete('/api/products/:id', verifyToken, async (req, res) => {
  try {
    const docRef = db.collection('products').doc(req.params.id);
    const doc = await docRef.get();

    if (!doc.exists) {
      return res.status(404).json({ error: 'Product not found' });
    }

    const existingData = doc.data();
    await docRef.delete();
    await deleteProductImage(existingData.imagePath);
    logger.info(`🗑️ Product deleted: ${req.params.id}`);

    const snapshot = await db.collection('products').get();
    const allProducts = [];
    snapshot.forEach((d) => {
      allProducts.push({ id: d.id, ...d.data() });
    });

    allProducts.sort((a, b) => {
      const orderA = a.order !== undefined ? a.order : 999999;
      const orderB = b.order !== undefined ? b.order : 999999;
      return orderA - orderB;
    });

    const batch = db.batch();
    allProducts.forEach((product, index) => {
      const ref = db.collection('products').doc(product.id);
      batch.update(ref, { order: index + 1 });
    });
    await batch.commit();

    logger.info(`🔢 Order reset for ${allProducts.length} products`);

    res.json({ message: 'Product deleted successfully' });
  } catch (error) {
    logger.error('Error deleting product:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ============ ADMIN SETTINGS ============
app.put('/api/admin/settings', verifyToken, [
  body('newUsername').optional({ checkFalsy: true }).isString().trim().isLength({ min: 1, max: 60 }).withMessage('Username tidak valid!'),
  body('currentPassword').isString().isLength({ min: 6 }).withMessage('Password minimal 6 karakter!'),
  body('newPassword').optional({ checkFalsy: true }).isString().isLength({ min: 6 }).withMessage('Password baru minimal 6 karakter!'),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      error: errors.array()[0].msg,
      errors: errors.array(),
    });
  }

  try {
    const { newUsername, currentPassword, newPassword } = req.body;
    const userId = req.user.id;

    const docRef = db.collection('admins').doc(userId);
    const doc = await docRef.get();

    if (!doc.exists) {
      return res.status(404).json({ error: 'Admin not found' });
    }

    const adminData = doc.data();

    const isValid = await bcrypt.compare(currentPassword, adminData.passwordHash);
    if (!isValid) {
      return res.status(401).json({ error: 'Password lama salah!' });
    }

    const updateData = {};

    if (newUsername && newUsername.trim() && newUsername.trim() !== adminData.username) {
      const cleanNewUsername = newUsername.trim();
      const existing = await db.collection('admins')
        .where('username', '==', cleanNewUsername)
        .get();

      const takenByOther = existing.docs.some((d) => d.id !== userId);
      if (takenByOther) {
        return res.status(400).json({ error: 'Username sudah digunakan!' });
      }

      updateData.username = cleanNewUsername;
    }

    if (newPassword) {
      updateData.passwordHash = await bcrypt.hash(newPassword, 12);
    }

    if (Object.keys(updateData).length === 0) {
      return res.status(400).json({ error: 'Tidak ada perubahan!' });
    }

    await docRef.update({
      ...updateData,
      updatedAt: new Date().toISOString(),
    });

    const updatedUsername = updateData.username || adminData.username;
    const newToken = jwt.sign(
      { id: userId, username: updatedUsername, role: 'admin' },
      JWT_SECRET,
      { expiresIn: '24h' }
    );

    logger.info(`✏️ Admin settings updated: ${adminData.username} → ${updatedUsername}`);
    res.json({
      success: true,
      message: 'Settings updated successfully!',
      token: newToken,
      admin: { id: userId, username: updatedUsername },
    });
  } catch (error) {
    logger.error('Error updating settings:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ============ HEALTH CHECK ============
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// ============ LOGIN LOGS ENDPOINTS ============
app.get('/api/admin/login-logs', verifyToken, async (req, res) => {
  try {
    const rawFilter = typeof req.query.filter === 'string' ? req.query.filter : 'all';
    const filter = ['all', 'success', 'failed'].includes(rawFilter) ? rawFilter : 'all';
    const parsedLimit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
    const fetchLimit = filter === 'all' ? parsedLimit : Math.min(parsedLimit * 4, 500);

    const snapshot = await db.collection('login_logs')
      .orderBy('timestamp', 'desc')
      .limit(fetchLimit)
      .get();

    let logs = [];
    snapshot.forEach((doc) => {
      logs.push({ id: doc.id, ...doc.data() });
    });

    if (filter === 'success') {
      logs = logs.filter((log) => log.success === true);
    } else if (filter === 'failed') {
      logs = logs.filter((log) => log.success === false);
    }

    logs = logs.slice(0, parsedLimit);

    logger.info(`📋 GET /api/admin/login-logs - ${logs.length} logs`);
    res.json(logs);
  } catch (error) {
    logger.error('Error fetching login logs:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.delete('/api/admin/login-logs/cleanup', verifyToken, async (req, res) => {
  try {
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    const snapshot = await db.collection('login_logs')
      .where('timestamp', '<', thirtyDaysAgo.toISOString())
      .get();

    const batch = db.batch();
    snapshot.forEach((doc) => {
      batch.delete(doc.ref);
    });

    await batch.commit();

    logger.info(`🗑️ Cleaned up ${snapshot.size} old login logs`);
    res.json({
      message: `Cleaned up ${snapshot.size} old login logs`,
      deleted: snapshot.size,
    });
  } catch (error) {
    logger.error('Error cleaning up logs:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ============ STATIC FRONTEND (SPA) ============
const clientDistPath = path.resolve(__dirname, '../../client/dist');
if (fs.existsSync(clientDistPath)) {
  app.use(express.static(clientDistPath));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api')) return next();
    res.sendFile(path.join(clientDistPath, 'index.html'));
  });
}

// ============ NOT FOUND HANDLER ============
app.use((req, res) => {
  res.status(404).json({ error: 'Endpoint not found' });
});

// ============ ERROR HANDLER ============
app.use((err, req, res, next) => {
  logger.error('Unhandled error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

// ============ START SERVER ============
app.listen(PORT, HOST, () => {
  console.log('\x1b[38;2;255;105;180m═══════════════════════════════════════════════════════════════════');
  console.log('  Server is running!');
  console.log(`\x1b[38;2;255;105;180m  ${firebaseConnected ? '🔥 Firebase Connected!' : '⚠️ In-Memory Store Active (no Firebase creds)'}\x1b[0m`);
  console.log(`\x1b[38;2;255;105;180m  http://${HOST}:${PORT}\x1b[0m`);
  console.log('\x1b[38;2;255;105;180m═══════════════════════════════════════════════════════════════════\x1b[0m');

  logger.info(`🚀 Server started on http://${HOST}:${PORT}`);
  logger.info(firebaseConnected ? '🔥 Firebase Connected' : '⚠️ Running with in-memory fallback store');
});