require('dotenv').config();
const express = require('express'),
  cors = require('cors'),
  helmet = require('helmet'),
  jwt = require('jsonwebtoken'),
  bcrypt = require('bcryptjs'),
  {
    MongoClient
  } = require('mongodb'),
  crypto = require('crypto'),
  net = require('net');
const QRCode = require('qrcode');
const mongoSanitize = require('express-mongo-sanitize');
const cloudinary = require('cloudinary').v2;
const multer = require('multer');
const {
  Readable
} = require('stream');
const {
  applyOwnerSave,
  newStaffOrders,
  parseImageDataUrl,
  moveEmbeddedImages
} = require('./lib/stateSync');
const subscription = require('./lib/subscription');
const autoBackup = require('./lib/autoBackup');
const dailySummary = require('./lib/dailySummary');
const nodemailer = require('nodemailer');
const app = express(),
  required = ['MONGODB_URI', 'JWT_SECRET', 'PLATFORM_ADMIN_EMAIL', 'PLATFORM_ADMIN_PASSWORD', 'FRONTEND_ORIGIN'];
for (const k of required) if (!process.env[k]) {
  console.error(`Missing environment variable: ${k}`);
  process.exit(1);
}
if (process.env.JWT_SECRET.length < 32) {
  console.error('JWT_SECRET must be at least 32 characters.');
  process.exit(1);
}
const allowedOrigins = process.env.FRONTEND_ORIGIN.split(',').map(x => x.trim()).filter(Boolean);
if (!allowedOrigins.length || allowedOrigins.includes('*') || allowedOrigins.some(x => {
  try {
    const u = new URL(x);
    return u.origin !== x || u.username || u.password || u.protocol !== 'https:' && !(process.env.NODE_ENV !== 'production' && u.hostname === 'localhost');
  } catch {
    return true;
  }
})) {
  console.error('FRONTEND_ORIGIN must contain exact HTTPS origins (wildcards and URL paths are not allowed).');
  process.exit(1);
}
if (process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET
  });
}
const mongo = new MongoClient(process.env.MONGODB_URI);
let db, restaurants, states, staffAccounts, securityLimits, sessions, menuImages;
/* Trust one hop of reverse proxy (Render, Vercel, Cloudflare) so clientIp() reads the real IP; without this x-forwarded-for is spoofable by clients */
app.set('trust proxy', 1);
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      baseUri: ["'self'"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      scriptSrc: ["'self'"],
      imgSrc: ["'self'", "data:", "https:"]
    }
  },
  hsts: {
    maxAge: 63072000,
    includeSubDomains: true,
    preload: true
  },
  crossOriginEmbedderPolicy: false,
  crossOriginOpenerPolicy: {
    policy: 'same-origin-allow-popups'
  }
}));
app.use(cors({
  origin: allowedOrigins,
  methods: ['GET', 'PUT', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  exposedHeaders: ['X-Request-Id']
}));
app.use(express.json({
  limit: '6mb'
}));
app.use(mongoSanitize({
  replaceWith: '_',
  allowDots: false
}));
/* Assign correlation ID to every request for audit trail */
app.use((req, res, next) => {
  req.requestId = crypto.randomUUID();
  res.set('X-Request-Id', req.requestId);
  next();
});
/* Global API security headers and no-cache */
app.use('/api', (_req, res, next) => {
  res.set('Cache-Control', 'no-store, private');
  res.set('Pragma', 'no-cache');
  res.set('X-Content-Type-Options', 'nosniff');
  next();
});
/* clientIp is defined below — global rate limit is applied after it is available */
let _globalRateLimitReady = false;
function attachGlobalRateLimit(app) {
  if (_globalRateLimitReady) return;
  _globalRateLimitReady = true;
  app.use('/api', (req, res, next) => {
    (async () => {
      const ip = clientIp(req),
        key = 'global-ip:' + crypto.createHash('sha256').update(ip).digest('hex');
      if (await bumpSecurityLimit(key, 60000, 2000)) {
        res.set('Retry-After', '60');
        return res.status(429).json({
          error: 'Too many requests from this device. Please wait and try again.'
        });
      }
      next();
    })().catch(() => next());
  });
}
/* Validate that :id path params are safe UUIDs or simple alphanumeric identifiers */
function safeId(req, res, next) {
  const id = req.params.id;
  if (id && !/^[a-zA-Z0-9_\-]{1,128}$/.test(id)) return res.status(400).json({
    error: 'Invalid identifier.'
  });
  next();
}
/* Validate :printerId path param against the known printer whitelist */
function safePrinterId(req, res, next) {
  const id = req.params.printerId;
  if (!id || !/^[a-zA-Z0-9_\-]{1,64}$/.test(id)) return res.status(400).json({
    error: 'Invalid printer ID.'
  });
  next();
}
const menuItem = (id, name, category, diet, price, half = null, full = null, extra = {}) => ({
  id,
  name,
  category,
  diet,
  price,
  prices: half === null && full === null ? null : {
    half,
    full
  },
  available: true,
  ...extra
});
const posDish = (id, name, category, variants, extra = {}) => {
  const list = variants.map(v => ({
    key: v.key,
    label: v.label,
    diet: v.diet || 'Veg',
    half: v.half ?? null,
    full: v.full ?? null,
    price: v.price ?? null
  }));
  const allPrices = list.flatMap(v => [v.half, v.full, v.price].filter(x => x != null).map(Number));
  const minPrice = allPrices.length ? Math.min(...allPrices) : 0;
  const first = list[0] || {};
  const prices = list.length === 1 && (first.half != null || first.full != null) ? {
    half: first.half,
    full: first.full
  } : null;
  return {
    id,
    name,
    category,
    diet: list.every(v => v.diet === 'Veg') ? 'Veg' : 'Non-Veg',
    price: minPrice,
    prices,
    variants: list,
    available: true,
    ...extra
  };
};
const initialState = {
  menu: [posDish('AF001', 'Fried Rice', 'Rice', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    half: 90,
    full: 160
  }, {
    key: 'egg',
    label: 'Egg',
    diet: 'Egg',
    half: 100,
    full: 180
  }, {
    key: 'chicken',
    label: 'Chicken',
    diet: 'Non-Veg',
    half: 110,
    full: 200
  }]), posDish('AF002', 'Schezwan Fried Rice', 'Rice', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    half: 100,
    full: 180
  }, {
    key: 'egg',
    label: 'Egg',
    diet: 'Egg',
    half: 110,
    full: 200
  }, {
    key: 'chicken',
    label: 'Chicken',
    diet: 'Non-Veg',
    half: 120,
    full: 220
  }]), posDish('AF003', 'Triple Schezwan Rice', 'Rice', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    half: 140,
    full: 250
  }, {
    key: 'egg',
    label: 'Egg',
    diet: 'Egg',
    half: 155,
    full: 275
  }, {
    key: 'chicken',
    label: 'Chicken',
    diet: 'Non-Veg',
    half: 170,
    full: 300
  }]), posDish('AF004', 'Hong Kong Fried Rice', 'Rice', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    half: 110,
    full: 200
  }, {
    key: 'egg',
    label: 'Egg',
    diet: 'Egg',
    half: 120,
    full: 220
  }, {
    key: 'chicken',
    label: 'Chicken',
    diet: 'Non-Veg',
    half: 130,
    full: 240
  }]), posDish('AF005', 'Singapore Fried Rice', 'Rice', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    half: 110,
    full: 200
  }, {
    key: 'egg',
    label: 'Egg',
    diet: 'Egg',
    half: 120,
    full: 220
  }, {
    key: 'chicken',
    label: 'Chicken',
    diet: 'Non-Veg',
    half: 130,
    full: 240
  }]), posDish('AF006', 'Burnt Garlic Fried Rice', 'Rice', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    half: 110,
    full: 200
  }, {
    key: 'egg',
    label: 'Egg',
    diet: 'Egg',
    half: 120,
    full: 220
  }, {
    key: 'chicken',
    label: 'Chicken',
    diet: 'Non-Veg',
    half: 130,
    full: 240
  }]), posDish('AF007', 'Combination Rice', 'Rice', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    half: 110,
    full: 200
  }, {
    key: 'egg',
    label: 'Egg',
    diet: 'Egg',
    half: 120,
    full: 220
  }, {
    key: 'chicken',
    label: 'Chicken',
    diet: 'Non-Veg',
    half: 130,
    full: 240
  }]), posDish('AF008', 'Manchurian Rice', 'Rice', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    half: 130,
    full: 240
  }, {
    key: 'chicken',
    label: 'Chicken',
    diet: 'Non-Veg',
    half: 160,
    full: 280
  }]), posDish('AF009', 'Hakka Noodles', 'Noodles', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    half: 90,
    full: 160
  }, {
    key: 'egg',
    label: 'Egg',
    diet: 'Egg',
    half: 100,
    full: 180
  }, {
    key: 'chicken',
    label: 'Chicken',
    diet: 'Non-Veg',
    half: 110,
    full: 200
  }]), posDish('AF010', 'Schezwan Noodles', 'Noodles', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    half: 100,
    full: 180
  }, {
    key: 'egg',
    label: 'Egg',
    diet: 'Egg',
    half: 110,
    full: 200
  }, {
    key: 'chicken',
    label: 'Chicken',
    diet: 'Non-Veg',
    half: 120,
    full: 220
  }]), posDish('AF011', 'Triple Schezwan Noodles', 'Noodles', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    half: 140,
    full: 250
  }, {
    key: 'egg',
    label: 'Egg',
    diet: 'Egg',
    half: 155,
    full: 275
  }, {
    key: 'chicken',
    label: 'Chicken',
    diet: 'Non-Veg',
    half: 170,
    full: 300
  }]), posDish('AF012', 'Hong Kong Noodles', 'Noodles', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    half: 110,
    full: 200
  }, {
    key: 'egg',
    label: 'Egg',
    diet: 'Egg',
    half: 120,
    full: 220
  }, {
    key: 'chicken',
    label: 'Chicken',
    diet: 'Non-Veg',
    half: 130,
    full: 240
  }]), posDish('AF013', 'Singapore Noodles', 'Noodles', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    half: 110,
    full: 200
  }, {
    key: 'egg',
    label: 'Egg',
    diet: 'Egg',
    half: 120,
    full: 220
  }, {
    key: 'chicken',
    label: 'Chicken',
    diet: 'Non-Veg',
    half: 130,
    full: 240
  }]), posDish('AF014', 'Manchurian Noodles', 'Noodles', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    half: 130,
    full: 240
  }, {
    key: 'chicken',
    label: 'Chicken',
    diet: 'Non-Veg',
    half: 160,
    full: 280
  }]), posDish('AF015', 'Manchow Soup', 'Soup', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    half: 70,
    full: 130
  }, {
    key: 'chicken',
    label: 'Chicken',
    diet: 'Non-Veg',
    half: 90,
    full: 160
  }]), posDish('AF016', 'Hot & Sour Soup', 'Soup', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    half: 70,
    full: 130
  }, {
    key: 'chicken',
    label: 'Chicken',
    diet: 'Non-Veg',
    half: 90,
    full: 160
  }]), posDish('AF017', 'Sweet Corn Soup', 'Soup', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    half: 70,
    full: 130
  }, {
    key: 'chicken',
    label: 'Chicken',
    diet: 'Non-Veg',
    half: 90,
    full: 160
  }]), posDish('AF018', 'Lemon Coriander Soup', 'Soup', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    half: 70,
    full: 130
  }, {
    key: 'chicken',
    label: 'Chicken',
    diet: 'Non-Veg',
    half: 90,
    full: 160
  }]), posDish('AF019', 'Clear Soup', 'Soup', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    half: 70,
    full: 130
  }, {
    key: 'chicken',
    label: 'Chicken',
    diet: 'Non-Veg',
    half: 90,
    full: 160
  }]), posDish('AF020', 'Chilli Gravy', 'Gravy', [{
    key: 'paneer',
    label: 'Paneer',
    diet: 'Veg',
    half: 130,
    full: 230
  }, {
    key: 'egg',
    label: 'Egg',
    diet: 'Egg',
    half: 120,
    full: 210
  }, {
    key: 'chicken',
    label: 'Chicken',
    diet: 'Non-Veg',
    half: 140,
    full: 250
  }]), posDish('AF021', 'Manchurian Gravy', 'Gravy', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    half: 110,
    full: 200
  }, {
    key: 'chicken',
    label: 'Chicken',
    diet: 'Non-Veg',
    half: 140,
    full: 250
  }]), posDish('AF022', 'Schezwan Gravy', 'Gravy', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    half: 110,
    full: 200
  }, {
    key: 'chicken',
    label: 'Chicken',
    diet: 'Non-Veg',
    half: 140,
    full: 250
  }]), posDish('AF023', 'Hot Garlic Gravy', 'Gravy', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    half: 120,
    full: 220
  }, {
    key: 'chicken',
    label: 'Chicken',
    diet: 'Non-Veg',
    half: 150,
    full: 270
  }]), posDish('AF024', 'Black Pepper Gravy', 'Gravy', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    half: 120,
    full: 220
  }, {
    key: 'chicken',
    label: 'Chicken',
    diet: 'Non-Veg',
    half: 150,
    full: 270
  }]), posDish('AF025', 'Chicken Kepsa', 'Kepsa', [{
    key: 'chicken',
    label: 'Chicken',
    diet: 'Non-Veg',
    half: 280,
    full: 520
  }], {
    hideVariantSelector: true
  }), posDish('AF026', 'Chicken Fry Kepsa', 'Kepsa', [{
    key: 'chicken',
    label: 'Chicken',
    diet: 'Non-Veg',
    half: 300,
    full: 560
  }], {
    hideVariantSelector: true
  }), posDish('AF027', 'Tandoori Chicken Kepsa', 'Kepsa', [{
    key: 'chicken',
    label: 'Chicken',
    diet: 'Non-Veg',
    half: 320,
    full: 420
  }], {
    hideVariantSelector: true
  }), posDish('AF028', 'Mutton Kepsa', 'Kepsa', [{
    key: 'mutton',
    label: 'Mutton',
    diet: 'Non-Veg',
    half: 380,
    full: 700
  }], {
    hideVariantSelector: true
  }), posDish('AF029', 'Coca-Cola', 'Cold Drinks', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    price: 40
  }], {
    hideVariantSelector: true
  }), posDish('AF030', 'Thums Up', 'Cold Drinks', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    price: 40
  }], {
    hideVariantSelector: true
  }), posDish('AF031', 'Sprite', 'Cold Drinks', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    price: 40
  }], {
    hideVariantSelector: true
  }), posDish('AF032', 'Fanta', 'Cold Drinks', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    price: 40
  }], {
    hideVariantSelector: true
  }), posDish('AF033', 'Fresh Lime Soda', 'Cold Drinks', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    price: 50
  }], {
    hideVariantSelector: true
  }), posDish('AF034', 'Fried Noodles', 'Extras', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    price: 20
  }], {
    hideVariantSelector: true
  }), posDish('AF035', 'Schezwan Chutney', 'Extras', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    price: 20
  }], {
    hideVariantSelector: true
  }), posDish('AF036', 'Boiled Egg', 'Extras', [{
    key: 'egg',
    label: 'Egg',
    diet: 'Egg',
    price: 20
  }], {
    hideVariantSelector: true
  }), posDish('AF037', 'Single Omelette', 'Extras', [{
    key: 'egg',
    label: 'Egg',
    diet: 'Egg',
    price: 30
  }], {
    hideVariantSelector: true
  }), posDish('AF038', 'Double Omelette', 'Extras', [{
    key: 'egg',
    label: 'Egg',
    diet: 'Egg',
    price: 50
  }], {
    hideVariantSelector: true
  }), posDish('AF039', 'Extra Gravy', 'Extras', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    price: 40
  }], {
    hideVariantSelector: true
  }), posDish('AF040', 'Mineral Water (1L)', 'Water', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    price: 20
  }], {
    hideVariantSelector: true
  }), posDish('AF041', 'Mineral Water (500ml)', 'Water', [{
    key: 'veg',
    label: 'Veg',
    diet: 'Veg',
    price: 10
  }], {
    hideVariantSelector: true
  })],
  inventory: [],
  orders: [],
  stockBatches: [],
  suppliers: [],
  purchases: [],
  expenses: []
};
let platformHash = bcrypt.hashSync(process.env.PLATFORM_ADMIN_PASSWORD, 12),
  platformSettings;
async function init() {
  await mongo.connect();
  db = mongo.db(process.env.MONGODB_DB || 'al_gazi');
  restaurants = db.collection('restaurants');
  states = db.collection('restaurant_state');
  menuImages = db.collection('menu_images');
  staffAccounts = db.collection('restaurant_staff');
  platformSettings = db.collection('platform_settings');
  securityLimits = db.collection('security_limits');
  sessions = db.collection('sessions');
  await securityLimits.createIndex({
    expiresAt: 1
  }, {
    expireAfterSeconds: 0
  });
  await sessions.createIndex({
    expiresAt: 1
  }, {
    expireAfterSeconds: 0
  });
  const savedPlatform = await platformSettings.findOne({
    _id: 'platform-admin'
  });
  if (savedPlatform?.passwordHash) platformHash = savedPlatform.passwordHash;
  await restaurants.createIndex({
    id: 1
  }, {
    unique: true
  });
  await restaurants.createIndex({
    email: 1
  }, {
    unique: true
  });
  await restaurants.createIndex({
    username: 1
  }, {
    unique: true,
    sparse: true
  });
  await staffAccounts.createIndex({
    username: 1
  }, {
    unique: true
  });
  await staffAccounts.createIndex({
    email: 1
  }, {
    unique: true
  });
  await staffAccounts.createIndex({
    restaurantId: 1
  });
  await states.createIndex({
    restaurantId: 1
  }, {
    unique: true
  });
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  if (email && process.env.ADMIN_PASSWORD) {
    const found = await restaurants.findOne({
      email
    });
    if (!found) {
      const id = 'restaurant-main';
      await restaurants.insertOne({
        id,
        name: 'Al-Gazi',
        ownerName: 'Restaurant Owner',
        email,
        phone: '',
        address: 'Main Branch',
        passwordHash: await bcrypt.hash(process.env.ADMIN_PASSWORD, 12),
        mustChangePassword: false,
        createdAt: new Date()
      });
      await states.insertOne({
        restaurantId: id,
        data: initialState,
        updatedAt: new Date()
      });
    }
  }
}
async function createSession(claims) {
  const sid = crypto.randomUUID(),
    expiresAt = new Date(Date.now() + 12 * 60 * 60 * 1000);
  await sessions.insertOne({
    id: sid,
    role: claims.role,
    sub: claims.sub,
    restaurantId: claims.restaurantId || null,
    staffId: claims.staffId || null,
    expiresAt,
    createdAt: new Date()
  });
  return jwt.sign({
    ...claims,
    sid
  }, process.env.JWT_SECRET, {
    expiresIn: '12h'
  });
}
function auth(req, res, next) {
  (async () => {
    const h = req.headers.authorization || '';
    if (!h.startsWith('Bearer ')) throw Error();
    req.user = jwt.verify(h.slice(7), process.env.JWT_SECRET);
    if (!req.user.sid) throw Error();
    const session = await sessions.findOne({
      id: req.user.sid,
      expiresAt: {
        $gt: new Date()
      }
    });
    if (!session || session.role !== req.user.role || session.sub !== req.user.sub || session.restaurantId !== (req.user.restaurantId || null) || session.staffId !== (req.user.staffId || null)) throw Error();
    if (req.user.role === 'platform_admin') {
      const setting = await platformSettings.findOne({
        _id: 'platform-admin'
      }, {
        projection: {
          tokenVersion: 1
        }
      });
      if (Number(req.user.ver || 0) !== Number(setting?.tokenVersion || 0)) throw Error();
    }
    next();
  })().catch(() => res.status(401).json({
    error: 'Your sign-in expired. Please sign in again.'
  }));
}
app.post('/api/auth/logout', auth, async (req, res) => {
  await sessions.deleteOne({
    id: req.user.sid
  });
  res.json({
    ok: true
  });
});
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024
  },
  fileFilter: (req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
    cb(allowed.includes(file.mimetype) ? null : new Error('Invalid file type'), allowed.includes(file.mimetype));
  }
});
app.post('/api/upload', auth, requireRole('restaurant_admin', 'restaurant_staff'), upload.single('image'), async (req, res) => {
  if (!process.env.CLOUDINARY_CLOUD_NAME) {
    return res.status(503).json({
      error: 'Image upload is not configured. Contact support.'
    });
  }
  if (!req.file) {
    return res.status(400).json({
      error: 'No image file provided.'
    });
  }
  try {
    const uploadStream = cloudinary.uploader.upload_stream({
        resource_type: 'image',
        folder: `al-gazi/${req.user.restaurantId}`
      }, (err, result) => {
        if (err) {
          console.error('Cloudinary upload error:', err.message);
          return res.status(500).json({
            error: 'Failed to upload image. Please try again.'
          });
        }
        res.json({
          url: result.secure_url,
          publicId: result.public_id,
          width: result.width,
          height: result.height
        });
      }),
      bufferStream = Readable.from(req.file.buffer);
    bufferStream.pipe(uploadStream);
  } catch (e) {
    console.error('Upload error:', e.message);
    res.status(500).json({
      error: 'Failed to process upload. Please try again.'
    });
  }
});
function clientIp(req) {
  for (const candidate of [req.get('cf-connecting-ip'), req.get('x-forwarded-for')?.split(',')[0]?.trim()]) if (candidate && net.isIP(candidate)) return candidate;
  return req.socket.remoteAddress || 'unknown';
}
/* Audit logger — structured JSON lines for security events */
function auditLog(event, req, extra = {}) {
  try {
    const entry = {
      ts: new Date().toISOString(),
      event,
      rid: req.requestId || '-',
      ip: clientIp(req),
      ...extra
    };
    console.log('[AUDIT]', JSON.stringify(entry));
  } catch {}
}
/* Attach global rate limiter now that clientIp is defined */
attachGlobalRateLimit(app);
async function bumpSecurityLimit(key, windowMs, limit) {
  const now = new Date(),
    expiresAt = new Date(now.getTime() + windowMs),
    result = await securityLimits.findOneAndUpdate({
      _id: key
    }, [{
      $set: {
        count: {
          $cond: [{
            $gt: ['$expiresAt', now]
          }, {
            $add: [{
              $ifNull: ['$count', 0]
            }, 1]
          }, 1]
        },
        expiresAt: {
          $cond: [{
            $gt: ['$expiresAt', now]
          }, '$expiresAt', expiresAt]
        }
      }
    }], {
      upsert: true,
      returnDocument: 'after'
    });
  const row = result?.value || result;
  return Number(row?.count || 0) > limit;
}
function loginThrottle(req, res, next) {
  (async () => {
    const ip = clientIp(req),
      id = String(req.body?.email || req.body?.loginId || '').trim().toLowerCase().slice(0, 254),
      digest = x => crypto.createHash('sha256').update(x).digest('hex'),
      windowMs = 15 * 60 * 1000,
      [ipBlocked, idBlocked] = await Promise.all([bumpSecurityLimit('login-ip:' + digest(ip), windowMs, 300), bumpSecurityLimit('login-id:' + digest(ip + '\n' + id), windowMs, 10)]);
    if (ipBlocked || idBlocked) {
      res.set('Retry-After', '900');
      return res.status(429).json({
        error: 'Too many sign-in attempts. Wait 15 minutes and try again.'
      });
    }
    next();
  })().catch(e => {
    console.error('Login throttling failed:', e.message);
    res.status(503).json({
      error: 'Sign-in is temporarily unavailable. Please try again shortly.'
    });
  });
}
async function clearLoginIdentity(req, id) {
  const digest = x => crypto.createHash('sha256').update(x).digest('hex');
  await securityLimits.deleteOne({
    _id: 'login-id:' + digest(clientIp(req) + '\n' + String(id || '').trim().toLowerCase().slice(0, 254))
  });
}
function tenantThrottle(scope, limit, windowMs) {
  return (req, res, next) => {
    (async () => {
      const tenant = String(req.user?.restaurantId || 'unknown'),
        key = 'traffic:' + scope + ':' + crypto.createHash('sha256').update(tenant).digest('hex');
      if (await bumpSecurityLimit(key, windowMs, limit)) {
        res.set('Retry-After', String(Math.ceil(windowMs / 1000)));
        return res.status(429).json({
          error: 'Too many requests. Please wait and try again.'
        });
      }
      next();
    })().catch(e => {
      console.error('Request throttling failed:', e.message);
      res.status(503).json({
        error: 'This action is temporarily unavailable. Please try again shortly.'
      });
    });
  };
}
function passwordIsValid(value) {
  return [...value].length >= 12 && Buffer.byteLength(value, 'utf8') <= 72;
}
function validStaffOrder(order, menu, inventory = []) {
  if (!order || typeof order !== 'object' || !String(order.id || '').trim() || String(order.id).length > 80 || !['Dine-in', 'Delivery', 'Pick Up', 'Takeaway'].includes(order.type) || !Array.isArray(order.items) || !order.items.length || order.items.length > 100) return false;
  if (String(order.customer || '').length > 120 || String(order.customerPhone || '').length > 32 || String(order.address || '').length > 500 || String(order.notes || '').length > 1000 || String(order.source || '').length > 40 || String(order.externalOrderId || '').length > 100 || String(order.table || '').length > 100) return false;
  const round2 = n => Math.round((n + Number.EPSILON) * 100) / 100,
    near = (a, b) => Number.isFinite(Number(a)) && Math.abs(Number(a) - b) < 0.011;
  let subtotal = 0,
    taxable = 0,
    expectedCost = 0;
  const recipeCostComplete = order.items.every(line => {
    const recipe = menu.find(x => x.id === line.menuItemId)?.recipe || [];
    return recipe.length > 0 && recipe.every(part => Number(inventory.find(i => i.id === part.inventoryId)?.cost || 0) > 0);
  });
  for (const line of order.items) {
    const item = menu.find(x => x.id === line.menuItemId),
      quantity = Number(line.quantity),
      price = Number(line.price),
      size = String(line.size || 'regular').toLowerCase(),
      variantKey = String(line.variant || '').toLowerCase();
    if (!item || item.available === false || !Number.isInteger(quantity) || quantity < 1 || quantity > 100 || !Number.isFinite(price) || price < 0) return false;
    if (Array.isArray(item.channels) && !item.channels.includes(order.type)) return false;
    const variantObj = Array.isArray(item.variants) && variantKey ? item.variants.find(v => String(v.key || '').toLowerCase() === variantKey) : null;
    const base = variantObj ? size === 'half' ? Number(variantObj.half) : size === 'full' ? Number(variantObj.full) : size === 'regular' ? Number(variantObj.price ?? variantObj.full ?? variantObj.half) : NaN : item.prices ? Number(item.prices[size]) : size === 'regular' ? Number(item.price) : NaN,
      cheese = Boolean(line.cheese),
      expected = base + (cheese ? Number(item.cheeseExtra || 0) : 0);
    if (!Number.isFinite(base) || !Number.isFinite(expected) || !near(price, expected) || String(line.name || '') !== String(item.name || '') || Boolean(line.taxExempt) !== Boolean(item.taxExempt)) return false;
    const lineTotal = price * quantity;
    subtotal += lineTotal;
    if (!item.taxExempt) taxable += lineTotal;
    for (const part of item.recipe || []) {
      const ingredient = inventory.find(x => x.id === part.inventoryId);
      if (ingredient) expectedCost += Number(part.quantity || 0) * quantity * (size === 'half' ? 0.5 : 1) * Number(ingredient.cost || 0);
    }
  }
  if (!near(order.subtotal, round2(subtotal))) return false;
  const rate = Number(order.taxRate),
    value = Number(order.discount),
    type = String(order.discountType || '');
  if (!Number.isFinite(rate) || rate < 0 || rate > 100 || !Number.isFinite(value) || value < 0 || type === 'percent' && value > 100 || !['amount', 'percent', 'bogo', 'complimentary'].includes(type)) return false;
  const discount = type === 'bogo' ? Math.min(subtotal, order.items.reduce((sum, x) => sum + Math.floor(Number(x.quantity) / 2) * Number(x.price), 0)) : type === 'complimentary' ? subtotal : Math.min(subtotal, type === 'percent' ? subtotal * Math.min(value, 100) / 100 : value);
  const tax = round2(Math.max(0, taxable - (subtotal ? discount * taxable / subtotal : 0)) * rate / 100),
    total = round2(subtotal - discount + tax),
    paid = Number(order.amountPaid);
  /* For 'percent' type order.discount is the percentage (not rupee amount); skip the rupee near() check — correctness is proven by taxAmount and total below */
  const discountFieldOk = type === 'percent' || near(order.discount, round2(discount));
  if (!discountFieldOk || !near(order.taxAmount, tax) || !near(order.total, total) || typeof order.amountPaid !== 'number' || !Number.isFinite(paid) || paid < 0 || paid > total + 0.01 || !near(order.costOfGoods, round2(expectedCost)) || Boolean(order.recipeCostComplete) !== recipeCostComplete) return false;
  const paymentParts = Array.isArray(order.paymentParts) ? order.paymentParts : [],
    partMethods = ['Cash', 'UPI', 'Due', 'Other', 'Card', 'Bank transfer', 'Part'];
  if (paymentParts.length > 10 || paymentParts.some(x => !x || !Number.isFinite(Number(x.amount)) || Number(x.amount) <= 0 || !partMethods.includes(x.method)) || paymentParts.length && !near(paymentParts.reduce((n, x) => n + Number(x.amount), 0), paid) || paid > 0 && paid < total && !paymentParts.length) return false;
  const payment = total <= 0 || paid >= total ? 'Paid' : paid > 0 ? 'Partial' : 'Pending';
  if (order.payment !== payment || !['Pending', 'Partial', 'Paid'].includes(order.payment) || !['Cash', 'UPI', 'Due', 'Other', 'Card', 'Part', 'Split', 'Bank transfer'].includes(order.paymentMethod)) return false;
  return ['Held', 'Received'].includes(order.status);
}
function requireRole(...roles) {
  return (req, res, next) => roles.includes(req.user?.role) ? next() : res.status(403).json({
    error: 'You do not have access to this action.'
  });
}
function normalizePhone(value) {
  let phone = String(value || '').trim();
  if (!phone) return '';
  if (phone.startsWith('+')) return /^\+[1-9]\d{7,14}$/.test(phone) ? phone : '';
  const digits = phone.replace(/\D/g, '');
  if (digits.length === 10) return (process.env.TWILIO_DEFAULT_COUNTRY_CODE || '+91') + digits;
  if (digits.length >= 11 && digits.length <= 15) return '+' + digits;
  return '';
}
async function sendCustomerNotification({
  channel,
  phone,
  body,
  templateSid,
  variables
}) {
  const accountSid = process.env.TWILIO_ACCOUNT_SID,
    authToken = process.env.TWILIO_AUTH_TOKEN;
  if (!accountSid || !authToken) throw Object.assign(Error('Messaging is not configured yet. Add the Twilio account settings to the API environment.'), {
    status: 503
  });
  const form = new URLSearchParams();
  form.set('To', channel === 'whatsapp' ? 'whatsapp:' + phone : phone);
  if (channel === 'whatsapp') {
    const sender = String(process.env.TWILIO_WHATSAPP_FROM || '').replace(/^whatsapp:/, '');
    if (!sender || !templateSid) throw Object.assign(Error('WhatsApp needs an approved sender and the matching confirmation template configured.'), {
      status: 503
    });
    form.set('From', 'whatsapp:' + sender);
    form.set('ContentSid', templateSid);
    form.set('ContentVariables', JSON.stringify(variables));
  } else {
    if (process.env.TWILIO_MESSAGING_SERVICE_SID) form.set('MessagingServiceSid', process.env.TWILIO_MESSAGING_SERVICE_SID);else if (process.env.TWILIO_SMS_FROM) form.set('From', process.env.TWILIO_SMS_FROM);else throw Object.assign(Error('SMS sender is not configured. Add a Twilio SMS sender or Messaging Service.'), {
      status: 503
    });
    form.set('Body', body);
  }
  const response = await fetch('https://api.twilio.com/2010-04-01/Accounts/' + encodeURIComponent(accountSid) + '/Messages.json', {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(accountSid + ':' + authToken).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: form
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error('Customer message provider rejected request:', response.status, result.code || '');
    throw Object.assign(Error('The message provider could not send this confirmation. Check the phone number and sender/template setup.'), {
      status: 502
    });
  }
  return {
    sid: result.sid,
    status: result.status || 'accepted'
  };
}
function restaurantAccess(req, res, next) {
  (async () => {
    const account = await restaurants.findOne({
      id: req.user.restaurantId
    }, {
      projection: {
        active: 1,
        mustChangePassword: 1,
        features: 1,
        tokenVersion: 1,
        plan: 1,
        trialEndsAt: 1
      }
    });
    if (!account || account.active === false) throw Object.assign(Error('This restaurant account is inactive.'), {
      status: 403
    });
    // Trial over: everything stops until the platform admin activates the plan or the owner enters a code.
    const sub = subscription.subscriptionOf(account);
    if (sub.locked) throw Object.assign(Error(sub.message || subscription.LOCK_MESSAGE), {
      status: 402,
      code: 'TRIAL_ENDED',
      plan: sub.plan
    });
    if (Number(req.user.accountVer ?? req.user.ver ?? 0) !== Number(account.tokenVersion || 0)) throw Object.assign(Error('Your sign-in expired because account security settings changed. Please sign in again.'), {
      status: 401
    });
    if (account.mustChangePassword) throw Object.assign(Error('Set your own password before continuing.'), {
      status: 403
    });
    if (req.user.role === 'restaurant_staff') {
      if (account.features?.staff === false) throw Object.assign(Error('Staff accounts are disabled for this restaurant.'), {
        status: 403
      });
      const staff = await staffAccounts.findOne({
        id: req.user.staffId,
        restaurantId: req.user.restaurantId
      }, {
        projection: {
          active: 1,
          mustChangePassword: 1,
          permissions: 1,
          username: 1,
          tokenVersion: 1
        }
      });
      if (!staff || staff.active === false) throw Object.assign(Error('This staff account is inactive.'), {
        status: 403
      });
      if (Number(req.user.ver || 0) !== Number(staff.tokenVersion || 0)) throw Object.assign(Error('Your sign-in expired because account security settings changed. Please sign in again.'), {
        status: 401
      });
      const enabled = account.features || {},
        requested = (staff.permissions || []).filter(k => k !== 'kitchen');
      if (!requested.length) throw Object.assign(Error('This account has no active restaurant permissions. Ask the restaurant admin to assign a staff role.'), {
        status: 403
      });
      req.user.permissions = requested.filter(k => !['menu', 'inventory', 'payments', 'purchases', 'expenses', 'staff'].includes(k) || enabled[k] !== false);
      req.user.username = staff.username;
      if (staff.mustChangePassword) throw Object.assign(Error('Set your own password before continuing.'), {
        status: 403
      });
    }
    req.restaurantAccount = account;
  })().then(() => next()).catch(async e => {
    if (e.code === 'TRIAL_ENDED') return res.status(402).json({
      error: e.message,
      code: 'TRIAL_ENDED',
      plan: e.plan,
      canActivate: req.user.role === 'restaurant_admin',
      contact: await supportContact()
    });
    res.status(e.status || 500).json({
      error: e.status ? e.message : 'Server error. Please try again.'
    });
  });
}
// Who to contact to buy the full plan (set by the platform admin in Settings); shown on the lock screen.
let supportContactCache = {
  at: 0,
  value: ''
};
async function supportContact() {
  if (Date.now() - supportContactCache.at < 60000) return supportContactCache.value;
  try {
    const x = await platformSettings.findOne({
      _id: 'platform-admin'
    }, {
      projection: {
        'appearance.supportContact': 1
      }
    });
    supportContactCache = {
      at: Date.now(),
      value: String(x?.appearance?.supportContact || '')
    };
  } catch {}
  return supportContactCache.value;
}
app.get('/health', (req, res) => res.json({
  ok: true
}));
app.post('/api/auth/platform/login', loginThrottle, async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase(),
    password = String(req.body?.password || '');
  if (Buffer.byteLength(email, 'utf8') > 254 || Buffer.byteLength(password, 'utf8') > 72) {
    auditLog('platform_login_fail', req, {
      reason: 'oversized_input'
    });
    return res.status(401).json({
      error: 'Email or password is incorrect.'
    });
  }
  const matches = email === process.env.PLATFORM_ADMIN_EMAIL.trim().toLowerCase() && (await bcrypt.compare(password, platformHash));
  if (!matches) {
    auditLog('platform_login_fail', req, {
      email
    });
    return res.status(401).json({
      error: 'Email or password is incorrect.'
    });
  }
  const setting = await platformSettings.findOne({
      _id: 'platform-admin'
    }, {
      projection: {
        tokenVersion: 1
      }
    }),
    [token] = await Promise.all([createSession({
      role: 'platform_admin',
      ver: Number(setting?.tokenVersion || 0),
      sub: email
    }), clearLoginIdentity(req, email)]);
  auditLog('platform_login_ok', req, {
    email
  });
  res.json({
    token,
    role: 'platform_admin'
  });
});
app.post('/api/auth/login', loginThrottle, async (req, res) => {
  const loginId = String(req.body?.email || req.body?.loginId || '').trim(),
    loginLower = loginId.toLowerCase(),
    password = String(req.body?.password || '');
  if (Buffer.byteLength(loginId, 'utf8') > 254 || Buffer.byteLength(password, 'utf8') > 72) return res.status(401).json({
    error: 'Email, username, or password is incorrect.'
  });
  if (loginLower === process.env.PLATFORM_ADMIN_EMAIL.trim().toLowerCase() && (await bcrypt.compare(password, platformHash))) {
    const setting = await platformSettings.findOne({
        _id: 'platform-admin'
      }, {
        projection: {
          tokenVersion: 1
        }
      }),
      token = await createSession({
        role: 'platform_admin',
        ver: Number(setting?.tokenVersion || 0),
        sub: loginLower
      });
    await clearLoginIdentity(req, loginLower);
    return res.json({
      token,
      role: 'platform_admin',
      mustChangePassword: false
    });
  }
  const [restaurant, staff] = await Promise.all([restaurants.findOne({
    $or: [{
      email: loginLower
    }, {
      id: loginId
    }, {
      username: loginLower
    }]
  }), staffAccounts.findOne({
    $or: [{
      email: loginLower
    }, {
      username: loginLower
    }]
  })]);
  if (restaurant && (await bcrypt.compare(password, restaurant.passwordHash))) {
    if (restaurant.active === false) return res.status(403).json({
      error: 'This restaurant account is inactive. Contact the platform admin.'
    });
    const [token] = await Promise.all([createSession({
      role: 'restaurant_admin',
      restaurantId: restaurant.id,
      ver: Number(restaurant.tokenVersion || 0),
      accountVer: Number(restaurant.tokenVersion || 0),
      sub: restaurant.email
    }), clearLoginIdentity(req, loginId)]);
    auditLog('login_ok', req, {
      role: 'restaurant_admin',
      restaurantId: restaurant.id
    });
    return res.json({
      token,
      role: 'restaurant_admin',
      mustChangePassword: restaurant.mustChangePassword
    });
  }
  if (!staff || !(await bcrypt.compare(password, staff.passwordHash))) {
    auditLog('login_fail', req, {
      loginId
    });
    return res.status(401).json({
      error: 'Email, username, or password is incorrect.'
    });
  }
  if (staff.active === false) return res.status(403).json({
    error: 'This staff account is inactive. Contact the restaurant owner.'
  });
  const owner = await restaurants.findOne({
    id: staff.restaurantId
  }, {
    projection: {
      active: 1
    }
  });
  if (!owner || owner.active === false) return res.status(403).json({
    error: 'This restaurant account is inactive.'
  });
  const permissions = staff.permissions || [],
    [token] = await Promise.all([createSession({
      role: 'restaurant_staff',
      restaurantId: staff.restaurantId,
      staffId: staff.id,
      ver: Number(staff.tokenVersion || 0),
      accountVer: Number(owner.tokenVersion || 0),
      username: staff.username,
      permissions,
      sub: staff.email
    }), clearLoginIdentity(req, loginId)]);
  auditLog('login_ok', req, {
    role: 'restaurant_staff',
    restaurantId: staff.restaurantId,
    staffId: staff.id
  });
  res.json({
    token,
    role: 'restaurant_staff',
    mustChangePassword: staff.mustChangePassword
  });
});
app.post('/api/auth/change-password', auth, requireRole('restaurant_admin', 'restaurant_staff'), async (req, res) => {
  const p = String(req.body?.password || '');
  if (!passwordIsValid(p)) return res.status(400).json({
    error: 'Choose a password with at least 12 characters and no more than 72 UTF-8 bytes.'
  });
  const update = {
    passwordHash: await bcrypt.hash(p, 12),
    mustChangePassword: false
  };
  if (req.user.role === 'restaurant_staff') await staffAccounts.updateOne({
    id: req.user.staffId,
    restaurantId: req.user.restaurantId
  }, {
    $set: update,
    $inc: {
      tokenVersion: 1
    }
  });else await restaurants.updateOne({
    id: req.user.restaurantId
  }, {
    $set: update,
    $inc: {
      tokenVersion: 1
    }
  });
  auditLog('password_changed', req, {
    role: req.user.role,
    sub: req.user.sub
  });
  res.json({
    ok: true,
    reauthenticate: true
  });
});
app.get('/api/platform/restaurants', auth, requireRole('platform_admin'), async (req, res) => {
  const rows = await restaurants.find({}).sort({
    createdAt: -1
  }).toArray();
  // size of each restaurant's data record (the save limit is dailySummary.SIZE_LIMIT)
  const sizes = new Map();
  try {
    for (const x of await states.aggregate([{
      $project: {
        _id: 0,
        restaurantId: 1,
        bytes: {
          $bsonSize: '$$ROOT'
        }
      }
    }]).toArray()) sizes.set(x.restaurantId, x.bytes);
  } catch (e) {
    console.error('Data size check failed', e.message);
  }
  res.json(rows.map(r => ({
    dataBytes: sizes.get(r.id) || 0,
    dataLimit: dailySummary.SIZE_LIMIT,
    id: r.id,
    name: r.name,
    ownerName: r.ownerName,
    email: r.email,
    username: r.username || '',
    phone: r.phone,
    address: r.address,
    gstin: r.gstin || '',
    taxRate: Number(r.taxRate) || 0,
    businessType: r.businessType || 'restaurant',
    website: r.website || '',
    features: r.features || null,
    active: r.active !== false,
    mustChangePassword: r.mustChangePassword,
    createdAt: r.createdAt,
    subscription: subscription.subscriptionOf(r),
    activationCodePending: Boolean(r.activationCodeHash),
    autoBackup: r.backupEmail ? {
      email: r.backupEmail,
      lastSentAt: r.lastAutoBackupAt || null,
      lastError: r.lastAutoBackupError || ''
    } : null
  })));
});
app.post('/api/platform/restaurants', auth, requireRole('platform_admin'), async (req, res) => {
  const b = req.body || {},
    name = String(b.name || '').trim(),
    ownerName = String(b.ownerName || '').trim(),
    email = String(b.email || '').trim().toLowerCase(),
    username = String(b.username || '').trim().toLowerCase(),
    phone = String(b.phone || '').trim(),
    address = String(b.address || '').trim(),
    gstin = String(b.gstin || '').trim().toUpperCase(),
    taxRate = Number(b.taxRate) || 0,
    businessType = String(b.businessType || 'restaurant'),
    website = String(b.website || '').trim(),
    trialDays = subscription.trialDaysForNew(b.trialDays),
    features = {
      billing: true,
      orders: true,
      reports: true,
      gst: true,
      menu: b.features?.menu !== false,
      payments: b.features?.payments !== false,
      inventory: b.features?.inventory !== false,
      delivery: b.features?.delivery !== false,
      tableService: b.features?.tableService !== false,
      customerDetails: b.features?.customerDetails !== false,
      purchases: b.features?.purchases !== false,
      expenses: b.features?.expenses !== false,
      staff: b.features?.staff !== false
    };
  if (trialDays === null) return res.status(400).json({
    error: 'Trial days must be a whole number from 0 (full plan) to 3650.'
  });
  if (!['restaurant', 'cafe', 'bakery', 'cloud_kitchen', 'food_truck', 'catering'].includes(businessType)) return res.status(400).json({
    error: 'Choose a valid restaurant business type.'
  });
  if (!Number.isFinite(taxRate) || taxRate < 0 || taxRate > 100) return res.status(400).json({
    error: 'Default GST rate must be between 0 and 100 percent.'
  });
  if (!name || !ownerName || !email || !username || !phone || !address) return res.status(400).json({
    error: 'Restaurant, owner, email, username, phone, and address are required.'
  });
  if (!Number.isFinite(taxRate) || taxRate < 0 || taxRate > 100) return res.status(400).json({
    error: 'Default GST rate must be between 0 and 100 percent.'
  });
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) return res.status(400).json({
    error: 'Username must be 3–32 characters and use letters, numbers, dots, underscores, or hyphens.'
  });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({
    error: 'Enter a valid owner email address.'
  });
  if (await staffAccounts.findOne({
    $or: [{
      email
    }, {
      username
    }, {
      email: username
    }, {
      username: email
    }]
  })) return res.status(409).json({
    error: 'This email or username is already used by a staff account.'
  });
  const id = crypto.randomUUID(),
    temporaryPassword = 'HG-' + crypto.randomBytes(9).toString('base64url'),
    createdAt = new Date();
  try {
    await restaurants.insertOne({
      id,
      name,
      ownerName,
      email,
      username,
      phone,
      address,
      gstin,
      taxRate,
      businessType,
      website,
      features,
      ...(trialDays > 0 ? subscription.trialFields(trialDays, createdAt) : {
        plan: 'full'
      }),
      passwordHash: await bcrypt.hash(temporaryPassword, 12),
      mustChangePassword: true,
      active: true,
      createdAt
    });
    await states.insertOne({
      restaurantId: id,
      data: initialState,
      updatedAt: createdAt
    });
    res.status(201).json({
      restaurant: {
        id,
        name,
        ownerName,
        email,
        username,
        phone,
        address,
        gstin,
        taxRate,
        businessType,
        website,
        features,
        mustChangePassword: true,
        temporaryPassword,
        subscription: subscription.subscriptionOf(trialDays > 0 ? subscription.trialFields(trialDays, createdAt) : {
          plan: 'full'
        })
      }
    });
  } catch (e) {
    if (e.code === 11000) return res.status(409).json({
      error: 'An admin account already uses this email or username.'
    });
    throw e;
  }
});
app.put('/api/platform/restaurants/:id', auth, requireRole('platform_admin'), safeId, async (req, res) => {
  const b = req.body || {},
    name = String(b.name || '').trim(),
    ownerName = String(b.ownerName || '').trim(),
    email = String(b.email || '').trim().toLowerCase(),
    username = String(b.username || '').trim().toLowerCase(),
    phone = String(b.phone || '').trim(),
    address = String(b.address || '').trim(),
    gstin = String(b.gstin || '').trim().toUpperCase(),
    taxRate = Number(b.taxRate) || 0,
    businessType = String(b.businessType || 'restaurant'),
    website = String(b.website || '').trim(),
    features = {
      billing: true,
      orders: true,
      reports: true,
      gst: true,
      menu: b.features?.menu !== false,
      payments: b.features?.payments !== false,
      inventory: b.features?.inventory !== false,
      delivery: b.features?.delivery !== false,
      tableService: b.features?.tableService !== false,
      customerDetails: b.features?.customerDetails !== false,
      purchases: b.features?.purchases !== false,
      expenses: b.features?.expenses !== false,
      staff: b.features?.staff !== false
    };
  if (!['restaurant', 'cafe', 'bakery', 'cloud_kitchen', 'food_truck', 'catering'].includes(businessType)) return res.status(400).json({
    error: 'Choose a valid restaurant business type.'
  });
  if (!name || !ownerName || !email || !username || !phone || !address) return res.status(400).json({
    error: 'Restaurant, owner, email, username, phone, and address are required.'
  });
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) return res.status(400).json({
    error: 'Username must be 3–32 characters and use letters, numbers, dots, underscores, or hyphens.'
  });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({
    error: 'Enter a valid owner email address.'
  });
  try {
    const r = await restaurants.findOneAndUpdate({
      id: req.params.id
    }, {
      $set: {
        name,
        ownerName,
        email,
        username,
        phone,
        address,
        gstin,
        taxRate,
        businessType,
        website,
        features
      }
    }, {
      returnDocument: 'after'
    });
    if (!r) return res.status(404).json({
      error: 'Restaurant not found.'
    });
    res.json({
      restaurant: {
        id: r.id,
        name: r.name,
        ownerName: r.ownerName,
        email: r.email,
        username: r.username || '',
        phone: r.phone,
        address: r.address,
        gstin: r.gstin || '',
        taxRate: Number(r.taxRate) || 0,
        businessType: r.businessType || 'restaurant',
        website: r.website || '',
        features: r.features || null,
        active: r.active !== false,
        mustChangePassword: r.mustChangePassword
      }
    });
  } catch (e) {
    if (e.code === 11000) return res.status(409).json({
      error: 'An admin account already uses this email or username.'
    });
    throw e;
  }
});
app.patch('/api/platform/restaurants/:id/status', auth, requireRole('platform_admin'), safeId, async (req, res) => {
  const active = !!req.body?.active,
    update = {
      $set: {
        active
      }
    };
  if (!active) update.$inc = {
    tokenVersion: 1
  };
  const r = await restaurants.findOneAndUpdate({
    id: req.params.id
  }, update, {
    returnDocument: 'after'
  });
  if (!r) return res.status(404).json({
    error: 'Restaurant not found.'
  });
  res.json({
    id: r.id,
    active: r.active
  });
});
// Platform admin: activate the full plan, or extend / restart the trial.
app.patch('/api/platform/restaurants/:id/subscription', auth, requireRole('platform_admin'), safeId, async (req, res) => {
  const b = req.body || {},
    action = String(b.action || '');
  const r = await restaurants.findOne({
    id: req.params.id
  });
  if (!r) return res.status(404).json({
    error: 'Restaurant not found.'
  });
  // full = lifetime; paid = paid subscription for N days; extend = more free-trial days; block = lock now
  let set;
  if (action === 'full') set = {
    plan: 'full',
    trialEndsAt: null
  };else if (action === 'block') set = {
    plan: 'blocked',
    trialEndsAt: null
  };else if (action === 'extend' || action === 'paid') {
    const days = subscription.validDays(b.days);
    if (!days) return res.status(400).json({
      error: 'Enter the number of days (1 to 3650).'
    });
    // paid days start from the end of the current paid period, otherwise from today
    const from = action === 'paid' && r.plan !== 'paid' ? new Date() : subscription.extendFrom(r);
    set = action === 'paid' ? subscription.paidFields(days, from) : subscription.trialFields(days, from);
  } else return res.status(400).json({
    error: 'Choose lifetime, paid days, extend trial, or block.'
  });
  await restaurants.updateOne({
    id: r.id
  }, {
    $set: {
      ...set,
      subscriptionUpdatedAt: new Date()
    },
    $unset: {
      activationCodeHash: '',
      activationCodeDays: '',
      activationCodeCreatedAt: ''
    }
  });
  auditLog('subscription_changed', req, {
    restaurantId: r.id,
    action,
    days: b.days
  });
  res.json({
    id: r.id,
    subscription: subscription.subscriptionOf(set)
  });
});
// Platform admin: a one-time activation code to give the owner after payment (days 0 or empty = full plan).
// Only a hash is stored and the code is shown once; a new code replaces the previous one.
app.post('/api/platform/restaurants/:id/activation-code', auth, requireRole('platform_admin'), safeId, async (req, res) => {
  const b = req.body || {},
    full = b.days === undefined || b.days === null || b.days === '' || Number(b.days) === 0,
    days = full ? 0 : subscription.validDays(b.days);
  if (!full && !days) return res.status(400).json({
    error: 'Enter the number of days (1 to 3650), or 0 for the full plan.'
  });
  const code = subscription.newActivationCode();
  const w = await restaurants.updateOne({
    id: req.params.id
  }, {
    $set: {
      activationCodeHash: subscription.hashCode(code),
      activationCodeDays: days,
      activationCodeCreatedAt: new Date()
    }
  });
  if (!w.matchedCount) return res.status(404).json({
    error: 'Restaurant not found.'
  });
  auditLog('activation_code_created', req, {
    restaurantId: req.params.id,
    days
  });
  res.json({
    code,
    days
  });
});
app.post('/api/platform/restaurants/:id/reset-password', auth, requireRole('platform_admin'), safeId, async (req, res) => {
  const r = await restaurants.findOne({
    id: req.params.id
  });
  if (!r) return res.status(404).json({
    error: 'Restaurant not found.'
  });
  const temporaryPassword = 'HG-' + crypto.randomBytes(9).toString('base64url');
  await restaurants.updateOne({
    id: r.id
  }, {
    $set: {
      passwordHash: await bcrypt.hash(temporaryPassword, 12),
      mustChangePassword: true
    },
    $inc: {
      tokenVersion: 1
    }
  });
  res.json({
    temporaryPassword
  });
});
app.delete('/api/platform/restaurants/:id', auth, requireRole('platform_admin'), safeId, async (req, res) => {
  const r = await restaurants.findOneAndDelete({
    id: req.params.id
  });
  if (!r) return res.status(404).json({
    error: 'Restaurant not found.'
  });
  await states.deleteOne({
    restaurantId: r.id
  });
  res.json({
    ok: true
  });
});
app.post('/api/platform/password', auth, requireRole('platform_admin'), async (req, res) => {
  const current = String(req.body?.currentPassword || ''),
    next = String(req.body?.newPassword || '');
  if (!(await bcrypt.compare(current, platformHash))) return res.status(400).json({
    error: 'Current password is incorrect.'
  });
  if (!passwordIsValid(next)) return res.status(400).json({
    error: 'Choose a password with at least 12 characters and no more than 72 UTF-8 bytes.'
  });
  if (await bcrypt.compare(next, platformHash)) return res.status(400).json({
    error: 'Choose a password you have not used before.'
  });
  platformHash = await bcrypt.hash(next, 12);
  await platformSettings.updateOne({
    _id: 'platform-admin'
  }, {
    $set: {
      passwordHash: platformHash,
      updatedAt: new Date()
    },
    $inc: {
      tokenVersion: 1
    }
  }, {
    upsert: true
  });
  res.json({
    ok: true,
    reauthenticate: true
  });
});
app.get('/api/platform/settings', auth, requireRole('platform_admin'), async (req, res) => {
  const x = await platformSettings.findOne({
    _id: 'platform-admin'
  }, {
    projection: {
      appearance: 1
    }
  });
  res.json({
    name: 'FiveM Infotech Billing Software',
    logoMode: 'text',
    logoText: 'FI',
    logoImage: '',
    primary: '#9f1d2d',
    accent: '#b42332',
    sidebar: '#761827',
    button: '#b42332',
    ...(x?.appearance || {})
  });
});
app.put('/api/platform/settings', auth, requireRole('platform_admin'), async (req, res) => {
  const b = req.body || {},
    appearance = {
      name: String(b.name || '').trim().slice(0, 60),
      logoMode: String(b.logoMode || 'text'),
      logoText: String(b.logoText || '').trim().slice(0, 8),
      logoImage: String(b.logoImage || ''),
      primary: String(b.primary || ''),
      accent: String(b.accent || ''),
      sidebar: String(b.sidebar || ''),
      button: String(b.button || ''),
      supportContact: String(b.supportContact || '').trim().slice(0, 120)
    };
  if (!appearance.name || !['text', 'initials', 'image', 'none'].includes(appearance.logoMode) || appearance.logoImage && !/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/.test(appearance.logoImage) || appearance.logoImage.length > 1500000 || appearance.logoMode === 'image' && !appearance.logoImage || ['primary', 'accent', 'sidebar', 'button'].some(k => !/^#[0-9a-fA-F]{6}$/.test(appearance[k]))) return res.status(400).json({
    error: 'Enter an application name and valid colors.'
  });
  await platformSettings.updateOne({
    _id: 'platform-admin'
  }, {
    $set: {
      appearance,
      updatedAt: new Date()
    }
  }, {
    upsert: true
  });
  supportContactCache.at = 0;
  res.json(appearance);
});
app.get('/api/platform/profile', auth, requireRole('platform_admin'), (req, res) => res.json({
  email: req.user.sub,
  role: 'platform_admin'
}));
const STAFF_PERMISSIONS = ['billing', 'orders', 'payments', 'menu', 'inventory', 'purchases', 'expenses', 'reports'];
app.get('/api/staff', auth, requireRole('restaurant_admin'), restaurantAccess, async (req, res) => {
  const account = await restaurants.findOne({
    id: req.user.restaurantId
  }, {
    projection: {
      features: 1
    }
  });
  if (account?.features?.staff === false) return res.status(403).json({
    error: 'Staff management is disabled for this restaurant.'
  });
  const rows = await staffAccounts.find({
    restaurantId: req.user.restaurantId
  }).sort({
    createdAt: -1
  }).toArray();
  res.json(rows.map(x => ({
    id: x.id,
    name: x.name,
    email: x.email,
    username: x.username,
    permissions: (x.permissions || []).filter(k => k !== 'kitchen'),
    active: x.active !== false,
    mustChangePassword: x.mustChangePassword,
    createdAt: x.createdAt
  })));
});
app.post('/api/staff', auth, requireRole('restaurant_admin'), restaurantAccess, async (req, res) => {
  const account = await restaurants.findOne({
    id: req.user.restaurantId
  }, {
    projection: {
      features: 1
    }
  });
  if (account?.features?.staff === false) return res.status(403).json({
    error: 'Staff management is disabled for this restaurant.'
  });
  const b = req.body || {},
    name = String(b.name || '').trim(),
    email = String(b.email || '').trim().toLowerCase(),
    username = String(b.username || '').trim().toLowerCase(),
    permissions = [...new Set((Array.isArray(b.permissions) ? b.permissions : []).filter(x => STAFF_PERMISSIONS.includes(x) && (['billing', 'orders', 'reports'].includes(x) || req.restaurantAccount.features?.[x] !== false)))];
  if (!name || !email || !username || permissions.length === 0) return res.status(400).json({
    error: 'Name, email, username, and at least one permission are required.'
  });
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) return res.status(400).json({
    error: 'Username must be 3–32 letters, numbers, dots, underscores, or hyphens.'
  });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({
    error: 'Enter a valid staff email address.'
  });
  if (email === process.env.PLATFORM_ADMIN_EMAIL.trim().toLowerCase() || username === process.env.PLATFORM_ADMIN_EMAIL.trim().toLowerCase() || (await staffAccounts.findOne({
    $or: [{
      email
    }, {
      username
    }, {
      email: username
    }, {
      username: email
    }]
  })) || (await restaurants.findOne({
    $or: [{
      email
    }, {
      username
    }, {
      email: username
    }, {
      username: email
    }]
  }))) return res.status(409).json({
    error: 'This email or username is already in use.'
  });
  const temporaryPassword = 'HG-' + crypto.randomBytes(9).toString('base64url'),
    staff = {
      id: crypto.randomUUID(),
      restaurantId: req.user.restaurantId,
      name,
      email,
      username,
      permissions,
      passwordHash: await bcrypt.hash(temporaryPassword, 12),
      mustChangePassword: true,
      active: true,
      createdAt: new Date()
    };
  try {
    await staffAccounts.insertOne(staff);
    res.status(201).json({
      staff: {
        id: staff.id,
        name,
        email,
        username,
        permissions,
        temporaryPassword
      }
    });
  } catch (e) {
    if (e.code === 11000) return res.status(409).json({
      error: 'This staff email or username is already in use.'
    });
    throw e;
  }
});
app.patch('/api/staff/:id', auth, requireRole('restaurant_admin'), restaurantAccess, safeId, async (req, res) => {
  const b = req.body || {},
    permissions = [...new Set((Array.isArray(b.permissions) ? b.permissions : []).filter(x => STAFF_PERMISSIONS.includes(x) && (['billing', 'orders', 'reports'].includes(x) || req.restaurantAccount.features?.[x] !== false)))];
  if (!permissions.length) return res.status(400).json({
    error: 'Select at least one permission.'
  });
  const x = await staffAccounts.findOneAndUpdate({
    id: req.params.id,
    restaurantId: req.user.restaurantId
  }, {
    $set: {
      permissions,
      active: b.active !== false
    },
    $inc: {
      tokenVersion: 1
    }
  }, {
    returnDocument: 'after'
  });
  if (!x) return res.status(404).json({
    error: 'Staff account not found.'
  });
  res.json({
    ok: true
  });
});
app.post('/api/staff/:id/reset-password', auth, requireRole('restaurant_admin'), restaurantAccess, safeId, async (req, res) => {
  const x = await staffAccounts.findOne({
    id: req.params.id,
    restaurantId: req.user.restaurantId
  });
  if (!x) return res.status(404).json({
    error: 'Staff account not found.'
  });
  const temporaryPassword = 'HG-' + crypto.randomBytes(9).toString('base64url');
  await staffAccounts.updateOne({
    id: x.id
  }, {
    $set: {
      passwordHash: await bcrypt.hash(temporaryPassword, 12),
      mustChangePassword: true
    },
    $inc: {
      tokenVersion: 1
    }
  });
  res.json({
    temporaryPassword
  });
});
app.delete('/api/staff/:id', auth, requireRole('restaurant_admin'), restaurantAccess, safeId, async (req, res) => {
  const x = await staffAccounts.deleteOne({
    id: req.params.id,
    restaurantId: req.user.restaurantId
  });
  if (!x.deletedCount) return res.status(404).json({
    error: 'Staff account not found.'
  });
  res.json({
    ok: true
  });
});
app.get('/api/payment-settings', auth, requireRole('restaurant_admin'), restaurantAccess, async (req, res) => {
  const r = await restaurants.findOne({
    id: req.user.restaurantId
  }, {
    projection: {
      _id: 0,
      upiId: 1,
      upiName: 1
    }
  });
  if (!r) return res.status(404).json({
    error: 'Restaurant profile not found.'
  });
  res.json({
    upiId: r.upiId || '',
    upiName: r.upiName || ''
  });
});
app.put('/api/payment-settings', auth, requireRole('restaurant_admin'), restaurantAccess, async (req, res) => {
  const upiId = String(req.body?.upiId || '').trim(),
    upiName = String(req.body?.upiName || '').trim();
  if (upiId && !/^[A-Za-z0-9._-]{2,256}@[A-Za-z0-9.-]{2,64}$/.test(upiId)) return res.status(400).json({
    error: 'Enter a valid UPI ID, for example restaurant@bank.'
  });
  if (upiName.length > 80) return res.status(400).json({
    error: 'Payee name must be 80 characters or fewer.'
  });
  if (upiId && !upiName) return res.status(400).json({
    error: 'Enter the name customers should see in their UPI app.'
  });
  await restaurants.updateOne({
    id: req.user.restaurantId
  }, {
    $set: {
      upiId,
      upiName,
      updatedAt: new Date()
    }
  });
  res.json({
    upiId,
    upiName
  });
});
app.post('/api/upi/qr', auth, requireRole('restaurant_admin', 'restaurant_staff'), restaurantAccess, tenantThrottle('upi-qr', 120, 3600000), async (req, res) => {
  if (req.user.role === 'restaurant_staff' && !(req.user.permissions || []).some(x => ['billing', 'payments'].includes(x))) return res.status(403).json({
    error: 'Billing or payments permission is required to create payment requests.'
  });
  const restaurant = await restaurants.findOne({
    id: req.user.restaurantId
  }, {
    projection: {
      _id: 0,
      name: 1,
      upiId: 1,
      upiName: 1
    }
  });
  if (!restaurant?.upiId) return res.status(409).json({
    error: 'Configure your restaurant UPI ID in Payments & bills first.'
  });
  const amount = Number(req.body?.amount),
    reference = String(req.body?.reference || '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 40);
  if (!Number.isFinite(amount) || amount <= 0 || Math.abs(Math.round(amount * 100) / 100 - amount) > 0.000001) return res.status(400).json({
    error: 'Bill amount must be greater than zero with at most two decimal places.'
  });
  if (!reference) return res.status(400).json({
    error: 'A bill reference is required.'
  });
  const upiUri = 'upi://pay?' + new URLSearchParams({
    pa: restaurant.upiId,
    pn: restaurant.upiName || restaurant.name || 'Restaurant',
    tr: reference,
    tn: 'Bill ' + reference,
    am: amount.toFixed(2),
    cu: 'INR'
  }).toString();
  try {
    const qrDataUrl = await QRCode.toDataURL(upiUri, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 320
    });
    res.json({
      qrDataUrl,
      upiUri,
      amount,
      reference,
      upiName: restaurant.upiName || restaurant.name || 'Restaurant',
      upiId: restaurant.upiId
    });
  } catch {
    res.status(500).json({
      error: 'Could not generate the UPI QR. Please try again.'
    });
  }
});
// The owner's account without the trial check (restaurantAccess refuses a locked account).
async function ownAccount(req) {
  const account = await restaurants.findOne({
    id: req.user.restaurantId
  });
  if (!account || account.active === false) throw Object.assign(Error('This restaurant account is inactive.'), {
    status: 403
  });
  if (Number(req.user.accountVer ?? req.user.ver ?? 0) !== Number(account.tokenVersion || 0)) throw Object.assign(Error('Your sign-in expired. Please sign in again.'), {
    status: 401
  });
  return account;
}
const sendError = (res, e) => res.status(e.status || 500).json({
  error: e.status ? e.message : 'Server error. Please try again.'
});
app.get('/api/subscription', auth, requireRole('restaurant_admin', 'restaurant_staff'), async (req, res) => {
  try {
    const account = await ownAccount(req);
    res.json({
      ...subscription.subscriptionOf(account),
      contact: await supportContact()
    });
  } catch (e) {
    sendError(res, e);
  }
});
app.post('/api/subscription/activate', auth, requireRole('restaurant_admin'), tenantThrottle('activate', 8, 15 * 60 * 1000), async (req, res) => {
  try {
    const account = await ownAccount(req);
    if (!subscription.codeMatches(req.body?.code, account.activationCodeHash)) {
      auditLog('activation_code_wrong', req, {
        restaurantId: account.id
      });
      return res.status(400).json({
        error: 'That activation code is not correct. Check it and try again.'
      });
    }
    const days = Number(account.activationCodeDays || 0);
    // a code for N days is a paid subscription; it adds to a running paid period, otherwise starts today
    const set = days > 0 ? subscription.paidFields(days, account.plan === 'paid' ? subscription.extendFrom(account) : new Date()) : {
      plan: 'full',
      trialEndsAt: null
    };
    // one-time use: only succeeds if the same code is still stored
    const w = await restaurants.updateOne({
      id: account.id,
      activationCodeHash: account.activationCodeHash
    }, {
      $set: {
        ...set,
        subscriptionUpdatedAt: new Date()
      },
      $unset: {
        activationCodeHash: '',
        activationCodeDays: '',
        activationCodeCreatedAt: ''
      }
    });
    if (!w.modifiedCount) return res.status(400).json({
      error: 'That activation code was already used.'
    });
    auditLog('activation_code_used', req, {
      restaurantId: account.id,
      days
    });
    res.json({
      ok: true,
      subscription: subscription.subscriptionOf(set)
    });
  } catch (e) {
    sendError(res, e);
  }
});
// ---------- automatic daily backup by email ----------
// Needs SMTP_USER + SMTP_PASS (a Gmail address and its Google "App password") and CRON_SECRET on the server.
let mailer = null;
const mailReady = () => Boolean(process.env.SMTP_USER && process.env.SMTP_PASS);
function getMailer() {
  if (!mailReady()) return null;
  if (!mailer) {
    const port = Number(process.env.SMTP_PORT || 465);
    mailer = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port,
      secure: port === 465,
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS
      }
    });
  }
  return mailer;
}
async function sendBackupMail(restaurant) {
  const m = getMailer();
  if (!m) throw Object.assign(Error('Automatic backup is not set up on the server yet (email sender missing).'), {
    status: 503
  });
  const st = await states.findOne({
    restaurantId: restaurant.id
  });
  const now = new Date();
  const backup = autoBackup.buildBackup(restaurant, st?.data, now);
  const mail = autoBackup.backupEmail(restaurant, backup, now);
  try {
    await m.sendMail({
      from: `"Al-Gazi POS Backup" <${process.env.SMTP_USER}>`,
      to: restaurant.backupEmail,
      subject: mail.subject,
      text: mail.text,
      attachments: [{
        filename: backup.filename,
        content: backup.json,
        contentType: 'application/json'
      }]
    });
  } catch (e) {
    const msg = String(e?.message || 'Email could not be sent').slice(0, 200);
    await restaurants.updateOne({
      id: restaurant.id
    }, {
      $set: {
        lastAutoBackupError: msg,
        lastAutoBackupTriedAt: now
      }
    });
    throw Object.assign(Error('The backup email could not be sent: ' + msg), {
      status: 502
    });
  }
  await restaurants.updateOne({
    id: restaurant.id
  }, {
    $set: {
      lastAutoBackupAt: now,
      lastAutoBackupDay: autoBackup.indiaDate(now),
      lastAutoBackupBytes: backup.bytes,
      lastAutoBackupError: ''
    }
  });
  return {
    sentAt: now.toISOString(),
    orderCount: backup.orderCount,
    bytes: backup.bytes
  };
}
const backupStatus = r => ({
  email: r.backupEmail || '',
  serverReady: mailReady(),
  lastSentAt: r.lastAutoBackupAt || null,
  lastBytes: r.lastAutoBackupBytes || 0,
  lastError: r.lastAutoBackupError || ''
});
app.get('/api/backup-settings', auth, requireRole('restaurant_admin'), restaurantAccess, async (req, res) => {
  const r = await restaurants.findOne({
    id: req.user.restaurantId
  });
  res.json(backupStatus(r || {}));
});
app.put('/api/backup-settings', auth, requireRole('restaurant_admin'), restaurantAccess, async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (email && !autoBackup.isEmail(email)) return res.status(400).json({
    error: 'Enter a valid email address, like name@gmail.com'
  });
  await restaurants.updateOne({
    id: req.user.restaurantId
  }, email ? {
    $set: {
      backupEmail: email
    }
  } : {
    $unset: {
      backupEmail: ''
    }
  });
  const r = await restaurants.findOne({
    id: req.user.restaurantId
  });
  res.json(backupStatus(r || {}));
});
// "Send a backup now": also a quick test that the automatic email works.
app.post('/api/backup/send-now', auth, requireRole('restaurant_admin'), restaurantAccess, tenantThrottle('backup-mail', 6, 60 * 60 * 1000), async (req, res) => {
  try {
    const r = await restaurants.findOne({
      id: req.user.restaurantId
    });
    if (!r?.backupEmail) return res.status(400).json({
      error: 'Save the Gmail address for backups first.'
    });
    const out = await sendBackupMail(r);
    res.json({
      ok: true,
      ...out,
      to: r.backupEmail
    });
  } catch (e) {
    sendError(res, e);
  }
});
// Called once a night by a scheduler. Sends today's backup to every active restaurant that set an address
// and has not had one today. Answers at once and works in the background (the scheduler may time out
// while the free server wakes up).
// Folds finished orders older than 30 days into day totals and removes them (see lib/dailySummary.js).
// Only called right after that night's backup email was sent, so every removed order is in Gmail.
// mode 'nightly' (after a successful backup email) or 'emergency' (no email; only when close to the size limit)
async function archiveOldOrders(restaurantId, mode = 'nightly') {
  const today = autoBackup.indiaDate();
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = await states.findOne({
      restaurantId
    });
    if (!current?.data) return null;
    const out = mode === 'emergency' ? dailySummary.emergency(current.data, today) : dailySummary.nightly(current.data, today);
    if (!out) return null;
    const w = await states.replaceOne({
      _id: current._id,
      rev: current.rev ?? null
    }, {
      restaurantId,
      data: out.data,
      rev: (Number(current.rev) || 0) + 1,
      updatedAt: new Date()
    });
    if (w.matchedCount) return out;
  }
  throw Error('the data kept changing; will try again tomorrow');
}
let cronRunning = false;
function cronKeyOk(req) {
  const want = process.env.CRON_SECRET || '';
  const got = String(req.get('x-cron-key') || req.query.key || '');
  if (want.length < 16 || !got) return false;
  const a = crypto.createHash('sha256').update(want).digest(),
    b = crypto.createHash('sha256').update(got).digest();
  return crypto.timingSafeEqual(a, b);
}
app.all('/api/cron/daily-backup', async (req, res) => {
  if (!cronKeyOk(req)) return res.status(403).json({
    error: 'Not allowed.'
  });
  if (cronRunning) return res.status(202).json({
    ok: true,
    running: true
  });
  cronRunning = true;
  res.status(202).json({
    ok: true,
    started: true,
    emailReady: mailReady()
  });
  try {
    const today = autoBackup.indiaDate();
    const list = await restaurants.find({
      active: {
        $ne: false
      }
    }).toArray();
    for (const r of list) {
      if (subscription.subscriptionOf(r).locked) continue; // locked: nothing changes, nothing to back up
      // 1. email the full backup (once a day); 2. only then fold old bills into day totals.
      // Without a working email nothing is removed, unless the data is close to the size limit (emergency),
      // so the app can never stop saving.
      let mode = 'emergency';
      if (r.lastAutoBackupDay === today) mode = 'nightly';else if (mailReady() && r.backupEmail) {
        try {
          await sendBackupMail(r);
          mode = 'nightly';
        } catch (e) {
          console.error('Daily backup failed for', r.id, e.message);
        }
      }
      try {
        const out = await archiveOldOrders(r.id, mode);
        if (out) console.log(`Day totals (${mode}): ${out.removed} orders, ${out.days} days, keeping ${out.keepDays} days for`, r.id);
      } catch (e) {
        console.error('Archive failed for', r.id, e.message);
      }
    }
  } catch (e) {
    console.error('Daily backup run failed', e.message);
  } finally {
    cronRunning = false;
  }
});
app.get('/api/profile', auth, requireRole('restaurant_admin', 'restaurant_staff'), restaurantAccess, async (req, res) => {
  const r = await restaurants.findOne({
    id: req.user.restaurantId
  }, {
    projection: {
      _id: 0,
      name: 1,
      ownerName: 1,
      email: 1,
      username: 1,
      phone: 1,
      address: 1,
      gstin: 1,
      taxRate: 1,
      taxLabel: 1,
      features: 1,
      upiId: 1,
      upiName: 1,
      website: 1,
      businessType: 1,
      backupEmail: 1,
      lastAutoBackupAt: 1,
      lastAutoBackupError: 1
    }
  });
  if (!r) return res.status(404).json({
    error: 'Restaurant profile not found.'
  });
  const backupHealth = autoBackup.backupHealth(r, mailReady());
  delete r.lastAutoBackupError;
  if (req.user.role === 'restaurant_staff') {
    const permissions = req.user.permissions || [],
      profile = {
        name: r.name,
        username: req.user.username,
        role: 'restaurant_staff',
        permissions,
        features: r.features || {},
        subscription: {
      ...subscription.subscriptionOf(req.restaurantAccount),
      contact: await supportContact()
    }
      };
    if (permissions.some(x => ['billing', 'orders', 'payments'].includes(x))) Object.assign(profile, {
      ownerName: r.ownerName,
      phone: r.phone,
      address: r.address,
      gstin: r.gstin,
      taxRate: r.taxRate,
      taxLabel: r.taxLabel,
      upiId: r.upiId,
      upiName: r.upiName
    });
    return res.json(profile);
  }
  res.json({
    ...r,
    role: 'restaurant_admin',
    permissions: ['billing', 'orders', 'payments', 'menu', 'inventory', 'purchases', 'expenses', 'reports', 'staff'],
    backupHealth,
    subscription: {
      ...subscription.subscriptionOf(req.restaurantAccount),
      contact: await supportContact()
    }
  });
});
// One background photo move per restaurant at a time. Uploads happen once, then the links are
// applied to the latest saved data (re-read each try) so edits made meanwhile are never overwritten.
const imageMoves = new Set();
const hasEmbeddedImage = data => (Array.isArray(data?.menu) ? data.menu : []).some(m => m && (typeof m.image === 'string' && m.image.startsWith('data:') || m.variantImages && Object.values(m.variantImages).some(v => typeof v === 'string' && v.startsWith('data:'))));
function moveImagesInBackground(req) {
  const restaurantId = req.user.restaurantId;
  if (imageMoves.has(restaurantId)) return;
  imageMoves.add(restaurantId);
  (async () => {
    const first = await states.findOne({
      restaurantId
    });
    if (!hasEmbeddedImage(first?.data)) return;
    const links = new Map();
    await moveEmbeddedImages(JSON.parse(JSON.stringify(first.data)), async src => {
      try {
        const url = await storeImage(req, src);
        if (url) links.set(src, url);
        return url;
      } catch (e) {
        console.error('Image move failed:', e.message);
        return '';
      }
    });
    if (!links.size) return;
    for (let attempt = 0; attempt < 5; attempt++) {
      const cur = await states.findOne({
        restaurantId
      });
      if (!cur?.data) return;
      const moved = await moveEmbeddedImages(cur.data, async src => links.get(src) || '');
      if (!moved) return;
      const u = await states.updateOne({
        _id: cur._id,
        rev: cur.rev ?? null
      }, {
        $set: {
          data: cur.data,
          updatedAt: new Date()
        },
        $inc: {
          rev: 1
        }
      });
      if (u.modifiedCount) {
        console.log(`Moved ${moved} embedded photo(s) out of restaurant ${restaurantId} data`);
        return;
      }
    }
  })().catch(e => console.error('Image move failed:', e.message)).finally(() => imageMoves.delete(restaurantId));
}
app.get('/api/state', auth, requireRole('restaurant_admin', 'restaurant_staff'), restaurantAccess, async (req, res) => {
  const q = await states.findOne({
      restaurantId: req.user.restaurantId
    }),
    data = q?.data || initialState;
  const rev = Number(q?.rev) || 0;
  // photos that older versions stored inside the data are moved out in the background,
  // so loading never waits on uploads; clients pick up the new links on their next refresh
  if (q && req.user.role === 'restaurant_admin') moveImagesInBackground(req);
  if (req.user.role === 'restaurant_admin') return res.json({
    ...data,
    _rev: rev
  });
  const p = req.user.permissions || [],
    canOperateOrders = p.includes('orders') || p.includes('billing');
  res.json({
    _rev: rev,
    menu: p.includes('menu') || p.includes('billing') || p.includes('orders') ? data.menu : [],
    inventory: p.includes('inventory') || p.includes('purchases') ? data.inventory : [],
    stockBatches: p.includes('inventory') || p.includes('purchases') ? data.stockBatches || [] : [],
    orders: canOperateOrders || p.includes('payments') || p.includes('reports') ? data.orders : [],
    suppliers: p.includes('purchases') ? data.suppliers || [] : [],
    purchases: p.includes('purchases') ? data.purchases || [] : [],
    expenses: p.includes('expenses') || p.includes('reports') ? data.expenses || [] : [],
    reservations: p.includes('orders') ? data.reservations || [] : [],
    customerLoyalty: canOperateOrders ? data.customerLoyalty || [] : [],
    tableCount: canOperateOrders ? Number(data.tableCount) || 10 : 0,
    tableAreas: canOperateOrders ? data.tableAreas || [] : []
  });
});
app.put('/api/state', auth, requireRole('restaurant_admin', 'restaurant_staff'), restaurantAccess, tenantThrottle('state-write', 300, 60000), async (req, res) => {
  const d = req.body;
  if (!d || !Array.isArray(d.menu) || !Array.isArray(d.inventory) || !Array.isArray(d.orders)) return res.status(400).json({
    error: 'State must include menu, inventory, and orders arrays.'
  });
  // photos are stored separately (Cloudinary or the menu_images collection); the state keeps only their links
  try {
    await moveEmbeddedImages(d, src => storeImage(req, src));
  } catch (e) {
    console.error('Image move failed:', e.message);
    return res.status(500).json({
      error: 'Could not save the dish photos. Please try again.'
    });
  }
  // a phone may still hold bills the server already folded into day totals, so the raw upload may be larger
  if (JSON.stringify(d).length > 12000000) return res.status(413).json({
    error: 'Data is too large. Please contact support.'
  });
  // optimistic concurrency: the write only succeeds if nobody saved since we read; otherwise merge again
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = await states.findOne({
        restaurantId: req.user.restaurantId
      }),
      old = current?.data || initialState,
      oldRev = Number(current?.rev) || 0;
    // orders already folded into day totals: a device that still has them must not bring them back
    if (old.archivedBefore) d.orders = d.orders.filter(o => !dailySummary.isArchivable(o, old.archivedBefore));
    let next = {
        ...old
      },
      merged = false;
    if (req.user.role === 'restaurant_admin') {
      ({
        next,
        merged
      } = applyOwnerSave(old, oldRev, d));
    } else {
      const p = req.user.permissions || [];
      if (p.includes('menu')) next.menu = d.menu;
      if (p.includes('inventory')) {
        next.inventory = d.inventory;
        next.stockBatches = Array.isArray(d.stockBatches) ? d.stockBatches : old.stockBatches || [];
      }
      if (p.includes('purchases')) {
        next.inventory = d.inventory;
        next.stockBatches = Array.isArray(d.stockBatches) ? d.stockBatches : old.stockBatches || [];
        next.suppliers = Array.isArray(d.suppliers) ? d.suppliers : old.suppliers || [];
        next.purchases = Array.isArray(d.purchases) ? d.purchases : old.purchases || [];
      }
      if (p.includes('expenses')) next.expenses = Array.isArray(d.expenses) ? d.expenses : old.expenses || [];
      const incoming = new Map(d.orders.map(x => [x.id, x]));
      if (p.includes('billing')) {
        const added = newStaffOrders(old.orders, d.orders),
          ids = new Set();
        if (added.some(x => !x?.id || ids.has(x.id) || !ids.add(x.id))) return res.status(400).json({
          error: 'Order IDs must be unique.'
        });
        if (added.some(x => !validStaffOrder(x, old.menu || [], old.inventory || []))) return res.status(400).json({
          error: 'The order price or totals do not match the current menu. Reopen the bill and try again.'
        });
        next.orders = [...(old.orders || []), ...added];
      }
      if (p.includes('orders')) {
        next.orders = (next.orders || old.orders || []).map(o => {
          const changed = incoming.get(o.id);
          if (!changed) return o;
          if (changed.status === 'Cancelled' && !p.includes('inventory') && !p.includes('purchases')) return o;
          const kitchenRank = {
            Held: -1,
            Received: 0,
            Preparing: 1,
            Ready: 2,
            Served: 3,
            Delivered: 3,
            Cancelled: 4
          };
          if (o.kitchenUpdatedAt && kitchenRank[changed.status] < kitchenRank[o.status]) return o;
          return {
            ...o,
            status: changed.status
          };
        });
        if (Array.isArray(d.reservations)) next.reservations = d.reservations;
      }
      if (p.includes('payments')) next.orders = (next.orders || old.orders || []).map(o => {
        const changed = incoming.get(o.id);
        return changed ? {
          ...o,
          payment: changed.payment,
          paymentMethod: changed.paymentMethod
        } : o;
      });
    }
    // day totals are made by the server; a device can only add days the server does not have (backup restore)
    const isOwner = req.user.role === 'restaurant_admin';
    const summaries = dailySummary.mergeSummaries(old.dailySummaries, isOwner ? d.dailySummaries : null);
    const archivedBefore = dailySummary.laterDay(old.archivedBefore, isOwner ? d.archivedBefore : '');
    if (Object.keys(summaries).length) next.dailySummaries = summaries;else delete next.dailySummaries;
    if (archivedBefore) {
      next.archivedBefore = archivedBefore;
      next.orders = (next.orders || []).filter(o => !dailySummary.isArchivable(o, archivedBefore));
    } else delete next.archivedBefore;
    // close to the size limit (backup email not working for a long time): fold the oldest paid bills into day
    // totals now, so saving never stops. The full data is still on the phone backups / earlier emails.
    const trimmed = dailySummary.emergency(next, autoBackup.indiaDate());
    if (trimmed) {
      next = trimmed.data;
      merged = true;
      console.log(`Day totals (on save): ${trimmed.removed} orders, keeping ${trimmed.keepDays} days for`, req.user.restaurantId);
    }
    if (dailySummary.sizeOf(next) > dailySummary.SIZE_LIMIT) return res.status(413).json({
      error: 'Data is too large. Please contact support.'
    });
    const doc = {
      restaurantId: req.user.restaurantId,
      data: next,
      rev: oldRev + 1,
      updatedAt: new Date()
    };
    const w = current ? await states.replaceOne({
      _id: current._id,
      rev: current.rev ?? null
    }, doc) : await states.replaceOne({
      restaurantId: req.user.restaurantId
    }, doc, {
      upsert: true
    });
    if (w.matchedCount || w.upsertedCount) return res.json({
      ok: true,
      rev: oldRev + 1,
      ...(merged && req.user.role === 'restaurant_admin' ? {
        state: {
          ...next,
          _rev: oldRev + 1
        }
      } : {})
    });
  }
  res.status(409).json({
    error: 'Another device is saving at the same moment. Please try again.'
  });
});

// Revision of the saved data, so devices can check cheaply whether another device changed something.
app.get('/api/state/rev', auth, requireRole('restaurant_admin', 'restaurant_staff'), restaurantAccess, async (req, res) => {
  const q = await states.findOne({
    restaurantId: req.user.restaurantId
  }, {
    projection: {
      rev: 1
    }
  });
  res.json({
    rev: Number(q?.rev) || 0
  });
});

// Dish photos: uploaded once, then referenced by link from the menu.
function publicBase(req) {
  return String(process.env.PUBLIC_API_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
}
async function storeImage(req, src) {
  const img = parseImageDataUrl(src);
  if (!img) return '';
  if (process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET) {
    const r = await cloudinary.uploader.upload(`data:${img.mime};base64,${img.buf.toString('base64')}`, {
      resource_type: 'image',
      folder: `al-gazi/${req.user.restaurantId}/menu`
    });
    return r.secure_url;
  }
  const id = crypto.randomBytes(16).toString('hex');
  await menuImages.insertOne({
    _id: id,
    restaurantId: req.user.restaurantId,
    mime: img.mime,
    data: img.buf,
    size: img.buf.length,
    createdAt: new Date()
  });
  return `${publicBase(req)}/api/images/${id}`;
}
app.post('/api/images', auth, requireRole('restaurant_admin', 'restaurant_staff'), restaurantAccess, tenantThrottle('image-upload', 60, 60000), async (req, res) => {
  if (req.user.role === 'restaurant_staff' && !(req.user.permissions || []).includes('menu')) return res.status(403).json({
    error: 'You do not have permission to change menu photos.'
  });
  const src = String(req.body?.dataUrl || '');
  if (!parseImageDataUrl(src)) return res.status(400).json({
    error: 'Choose a JPG, PNG, WebP or GIF image up to 3 MB.'
  });
  try {
    res.json({
      url: await storeImage(req, src)
    });
  } catch (e) {
    console.error('Image upload failed:', e.message);
    res.status(500).json({
      error: 'Could not upload the photo. Please try again.'
    });
  }
});
app.get('/api/images/:id', async (req, res) => {
  const id = String(req.params.id || '');
  if (!/^[a-f0-9]{32}$/.test(id)) return res.status(404).end();
  const img = await menuImages.findOne({
    _id: id
  });
  if (!img) return res.status(404).end();
  res.removeHeader('Pragma');
  res.set({
    'Content-Type': img.mime,
    'Cache-Control': 'public, max-age=31536000, immutable',
    'Cross-Origin-Resource-Policy': 'cross-origin'
  });
  res.send(Buffer.from(img.data.buffer ?? img.data));
});
app.post('/api/notifications/order', auth, requireRole('restaurant_admin', 'restaurant_staff'), restaurantAccess, tenantThrottle('customer-messages', 240, 3600000), async (req, res) => {
  const stateDoc = await states.findOne({
      restaurantId: req.user.restaurantId
    }),
    orders = stateDoc?.data?.orders || [],
    order = orders.find(x => x.id === String(req.body?.id || ''));
  if (!order) return res.status(404).json({
    error: 'Order not found.'
  });
  if (!order.confirmationConsent) return res.status(400).json({
    error: 'Customer message consent was not recorded.'
  });
  if (order.confirmationQueuedAt) return res.json({
    queued: true,
    duplicate: true,
    channel: order.confirmationChannel
  });
  if (order.status === 'Held') return res.status(400).json({
    error: 'Held orders do not send customer confirmations.'
  });
  const channel = order.confirmationChannel;
  if (!['sms', 'whatsapp'].includes(channel)) return res.status(400).json({
    error: 'Choose SMS or WhatsApp for this confirmation.'
  });
  const phone = normalizePhone(order.customerPhone);
  if (!phone) return res.status(400).json({
    error: 'Enter a valid customer phone number with country code.'
  });
  const restaurant = await restaurants.findOne({
      id: req.user.restaurantId
    }, {
      projection: {
        name: 1
      }
    }),
    name = restaurant?.name || 'Restaurant',
    items = (order.items || []).map(x => String(x.quantity || 1) + ' × ' + String(x.name || 'Item') + (x.size && x.size !== 'regular' ? ' (' + x.size + ')' : '')).slice(0, 8).join(', '),
    total = '₹' + Number(order.total || 0).toLocaleString('en-IN'),
    body = 'Thank you, ' + (order.customer || 'Guest') + '. Your order ' + order.id + ' at ' + name + ' (' + order.type + ') is confirmed. Items: ' + (items || 'as ordered') + '. Total: ' + total + '. Payment: ' + (order.payment || 'Pending') + '.';
  const variables = {
    '1': String(order.customer || 'Guest'),
    '2': name,
    '3': String(order.id),
    '4': String(order.type || 'Order'),
    '5': items || 'As ordered',
    '6': total,
    '7': String(order.payment || 'Pending')
  };
  try {
    const sent = await sendCustomerNotification({
      channel,
      phone,
      body,
      templateSid: process.env.TWILIO_ORDER_WHATSAPP_CONTENT_SID,
      variables
    });
    const sentAt = new Date();
    await states.updateOne({
      restaurantId: req.user.restaurantId,
      'data.orders.id': order.id
    }, {
      $set: {
        'data.orders.$.confirmationQueuedAt': sentAt,
        'data.orders.$.confirmationMessageSid': sent.sid
      }
    });
    res.json({
      queued: true,
      channel,
      status: sent.status
    });
  } catch (error) {
    res.status(error.status || 502).json({
      error: error.message || 'Could not send the confirmation.'
    });
  }
});
app.post('/api/notifications/reservation', auth, requireRole('restaurant_admin', 'restaurant_staff'), restaurantAccess, tenantThrottle('customer-messages', 240, 3600000), async (req, res) => {
  const stateDoc = await states.findOne({
      restaurantId: req.user.restaurantId
    }),
    reservations = stateDoc?.data?.reservations || [],
    reservation = reservations.find(x => x.id === String(req.body?.id || ''));
  if (!reservation) return res.status(404).json({
    error: 'Reservation not found.'
  });
  if (!reservation.confirmationConsent) return res.status(400).json({
    error: 'Customer message consent was not recorded.'
  });
  if (reservation.confirmationQueuedAt) return res.json({
    queued: true,
    duplicate: true,
    channel: reservation.confirmationChannel
  });
  const channel = reservation.confirmationChannel;
  if (!['sms', 'whatsapp'].includes(channel)) return res.status(400).json({
    error: 'Choose SMS or WhatsApp for this confirmation.'
  });
  const phone = normalizePhone(reservation.phone);
  if (!phone) return res.status(400).json({
    error: 'Enter a valid customer phone number with country code.'
  });
  const restaurant = await restaurants.findOne({
      id: req.user.restaurantId
    }, {
      projection: {
        name: 1
      }
    }),
    name = restaurant?.name || 'Restaurant',
    date = reservation.date ? new Date(reservation.date + 'T12:00:00').toLocaleDateString('en-IN', {
      day: 'numeric',
      month: 'short',
      year: 'numeric'
    }) : 'Date to be confirmed',
    table = reservation.tableLabel || 'Table to be confirmed',
    guests = String(reservation.guests || 1),
    body = 'Hello ' + (reservation.customer || 'Guest') + ', your table at ' + name + ' is reserved for ' + date + ' at ' + (reservation.time || 'time to be confirmed') + '. Table: ' + table + '. Guests: ' + guests + '.' + (reservation.notes ? ' Note: ' + reservation.notes : '');
  const variables = {
    '1': String(reservation.customer || 'Guest'),
    '2': name,
    '3': date,
    '4': String(reservation.time || ''),
    '5': table,
    '6': guests,
    '7': String(reservation.notes || '')
  };
  try {
    const sent = await sendCustomerNotification({
      channel,
      phone,
      body,
      templateSid: process.env.TWILIO_RESERVATION_WHATSAPP_CONTENT_SID,
      variables
    });
    const sentAt = new Date();
    await states.updateOne({
      restaurantId: req.user.restaurantId,
      'data.reservations.id': reservation.id
    }, {
      $set: {
        'data.reservations.$.confirmationQueuedAt': sentAt,
        'data.reservations.$.confirmationMessageSid': sent.sid
      }
    });
    res.json({
      sent: true,
      channel,
      status: sent.status
    });
  } catch (error) {
    res.status(error.status || 502).json({
      error: error.message || 'Could not send the confirmation.'
    });
  }
});
app.post('/api/menu-items/:itemId/image', auth, requireRole('restaurant_admin', 'restaurant_staff'), restaurantAccess, safeId, upload.single('image'), async (req, res) => {
  if (!process.env.CLOUDINARY_CLOUD_NAME) {
    return res.status(503).json({
      error: 'Image upload is not configured. Contact support.'
    });
  }
  if (!req.file) {
    return res.status(400).json({
      error: 'No image file provided.'
    });
  }
  const itemId = req.params.itemId,
    rawVariant = String(req.body?.variant || '').toLowerCase(),
    variant = /^[a-z0-9_-]{1,32}$/.test(rawVariant) ? rawVariant : null;
  try {
    const uploadStream = cloudinary.uploader.upload_stream({
        resource_type: 'image',
        folder: `al-gazi/${req.user.restaurantId}/menu-items`,
        public_id: `${itemId}${variant ? '-' + variant : ''}`
      }, (err, result) => {
        if (err) {
          console.error('Cloudinary upload error:', err.message);
          return res.status(500).json({
            error: 'Failed to upload image. Please try again.'
          });
        }
        const stateDoc = states.findOne({
          restaurantId: req.user.restaurantId
        });
        stateDoc.then(doc => {
          const data = doc?.data || initialState,
            menu = data.menu || [],
            item = menu.find(m => m.id === itemId);
          if (item) {
            if (variant && Array.isArray(item.variants)) {
              item.variantImages = item.variantImages || {};
              item.variantImages[variant] = result.secure_url;
            } else {
              item.image = result.secure_url;
            }
            states.updateOne({
              restaurantId: req.user.restaurantId
            }, {
              $set: {
                'data.menu': menu,
                updatedAt: new Date()
              }
            }, {
              upsert: true
            });
          }
          res.json({
            url: result.secure_url,
            publicId: result.public_id,
            width: result.width,
            height: result.height,
            itemId,
            variant
          });
        });
      }),
      bufferStream = Readable.from(req.file.buffer);
    bufferStream.pipe(uploadStream);
  } catch (e) {
    console.error('Upload error:', e.message);
    res.status(500).json({
      error: 'Failed to process upload. Please try again.'
    });
  }
});
app.get('/api/menu-items/:itemId/images', auth, requireRole('restaurant_admin', 'restaurant_staff'), restaurantAccess, safeId, async (req, res) => {
  const itemId = req.params.itemId,
    doc = await states.findOne({
      restaurantId: req.user.restaurantId
    }),
    menu = doc?.data?.menu || [],
    item = menu.find(m => m.id === itemId);
  if (!item) return res.status(404).json({
    error: 'Menu item not found.'
  });
  res.json({
    itemId,
    name: item.name,
    image: item.image || null,
    variantImages: item.variantImages || {}
  });
});
/* ============ THERMAL PRINTER API ============ */
const ThermalPrinterService = require('./print-service.js');
const printerService = new ThermalPrinterService();
/* Printer routes require auth + restaurant role + restaurant account access */
app.get('/api/print/printers', auth, requireRole('restaurant_admin', 'restaurant_staff'), restaurantAccess, (req, res) => {
  try {
    const printers = Object.entries(printerService.printers).map(([id, config]) => ({
      id,
      name: config.name,
      host: config.host,
      port: config.port
    }));
    res.json(printers);
  } catch {
    res.status(500).json({
      error: 'Could not list printers.'
    });
  }
});
app.post('/api/print/test/:printerId', auth, requireRole('restaurant_admin', 'restaurant_staff'), restaurantAccess, safePrinterId, async (req, res) => {
  try {
    const result = await printerService.testPrinter(req.params.printerId);
    res.json({
      success: true,
      printer: result.printer
    });
  } catch {
    res.status(503).json({
      error: 'Printer is not reachable. Check it is on and connected to the network.'
    });
  }
});
app.post('/api/print/bill', auth, requireRole('restaurant_admin', 'restaurant_staff'), restaurantAccess, async (req, res) => {
  try {
    const {
      printerId,
      billData
    } = req.body;
    if (!printerId || typeof printerId !== 'string' || !/^[a-zA-Z0-9_\-]{1,64}$/.test(printerId) || !billData) return res.status(400).json({
      error: 'printerId and billData required'
    });
    const buffer = printerService.formatBill(billData);
    const result = await printerService.print(printerId, buffer);
    res.json({
      success: true,
      printer: result.printer
    });
  } catch {
    res.status(500).json({
      error: 'Print failed. Check the printer connection and try again.'
    });
  }
});
app.use((err, req, res, next) => {
  const rid = req.requestId || '-';
  console.error('[ERROR]', JSON.stringify({
    ts: new Date().toISOString(),
    rid,
    message: err?.message || String(err),
    stack: process.env.NODE_ENV === 'development' ? err?.stack : undefined
  }));
  if (res.headersSent) return;
  res.status(500).json({
    error: 'Server error. Please try again.'
  });
});
const port = Number(process.env.PORT) || 10000;
init().then(() => app.listen(port, '0.0.0.0', () => console.log(`Al-Gazi API listening on ${port}`))).catch(e => {
  console.error('Database startup failed:', e.message);
  process.exit(1);
});
